// scripts/e2e-composer.mjs — the chat COMPOSERS (and the context gauge that lives in their footer), end to
// end, against the BUILT bundle (dist/) in headless Chromium. Four owner-reported bugs (v1.31.4), each of
// which passes every unit test and only shows in a real engine / layout:
//
//   A. TYPING MADE THE TRANSCRIPT JUMP. With the composer tall (or growing) and the transcript scrolled
//      to the bottom, typing hid the end of the reply behind the input and surfaced the jump-to-bottom
//      button: the composer's autosize collapsed the textarea to one row on every keystroke, the
//      transcript's scroller grew, the browser clamped its scrollTop, and useStickToBottom read the
//      clamp as "the user scrolled up". (lib/autosizeTextarea.ts, lib/useStickToBottom.ts)
//   B. THE KANBAN COMPOSER COULD START MAXED OUT. The chat column collapses to 0px (persisted) while the
//      pane stays mounted; the autosize measured a zero-width textarea (placeholder wrapping one char
//      per line → scrollHeight in the thousands → clamped to the 200px cap) and never re-measured.
//   C. ATTACHED IMAGES COULD NOT BE ENLARGED in Chat and Kanban (Code's could): the composer thumbnail
//      had no click handler, so there was no way to look at what you were about to send.
//   D. COMPACT SAID "TOO SHORT" FOR A GIANT PASTE. A chat whose only big thing was ONE pasted message (the
//      owner's was ~700k) could never be compacted: compaction always keeps the newest 6 messages verbatim
//      and wants >= 4 new ones. (lib/compaction.ts pickCompactionTarget — now exempts a message >= 200k tokens)
//
// Per surface it asserts (Code, Chat, Kanban):
//   A1–A8  the transcript stays pinned to the bottom through growing, typing at the cap, shrinking and
//          clearing the composer; the jump button never appears; a reader who scrolled UP is not yanked;
//   B      a composer opened from a collapsed column (and one toggled hidden → shown) is one row, not 200px;
//   C      a pasted image's thumbnail opens a full-screen lightbox (click → open, Esc / backdrop / × close),
//          and the thumbnail's own × still just removes it;
//   E      the same thumbnail in the inline EDIT-and-resend box opens the lightbox WITHOUT discarding the edit:
//          closing it (backdrop, ×) and one Escape with focus still in the edit textarea leave the typed text;
//   F      a composer WITH text re-fits when its box is narrowed / widened (the settled width observer);
//   G      …and a draft is never left clipped DURING a continuous width change (a drag) — text grows per frame;
//   H      (Code) Stop cancels the BLOCKING pre-send summarization of an answered giant paste (the fake model
//          holds it open): the request is aborted, the turn ends "Stopped.", nothing is sent, nothing is stuck;
//   D      (Code) a stopped chat holding one 800k-char paste: Compact now / typed /compact summarize it (the
//          paste's head AND tail reach the summarizer, clipped and marked), the gauge drops, and the NEXT
//          request carries the summary instead of the paste; an ordinary paste is still "too short" and costs
//          no model call.
//
// The real app mounts in a plain browser with a FAKE desktop bridge (same one as e2e-long-conversation):
// `window.__TAURI_INTERNALS__` answers the `db_*` commands from an in-memory store served over local HTTP;
// the model is a fake Ollama (page.route) that advertises vision so image attach is allowed.
//
// Checks are SOFT: every one is recorded and the run reports them all (so a run against an OLD build lists
// every bug it still has), then exits 1 if any failed.
//
// Usage:   npm run build && node scripts/e2e-composer.mjs                   (assumes dist/ exists)
//          node scripts/e2e-composer.mjs --surface=kanban
//          node scripts/e2e-composer.mjs --only=scroll|collapsed|image|edit|refit|drag|compact|stop
//          node scripts/e2e-composer.mjs --dist=/path/to/other/dist         (an OLDER build — it must FAIL on one without the fix)
//          node scripts/e2e-composer.mjs --shots=/some/dir                  (also save screenshots)
// Needs `npm install` (playwright devDependency) and a Chromium (`npx playwright install chromium`).
// Plain Node, no shell, no POSIX-only paths (AGENTS.md golden rule #9). Not part of the release gate — run it
// by hand after touching a composer, lib/autosizeTextarea.ts, useStickToBottom, or a pane's transcript layout.

import http from 'node:http';
import { deflateSync } from 'node:zlib';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';

const ROOT = process.cwd();
const arg = (name, fallback) => {
    const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : fallback;
};
// resolve(): the static server's `startsWith(DIST)` traversal guard compares against join()'s output, which uses the
// platform separator — a forward-slash --dist on Windows would otherwise fail every request.
const DIST = resolve(arg('dist', join(ROOT, 'dist')));
const SURFACES = arg('surface', 'all') === 'all' ? ['code', 'chat', 'kanban'] : [arg('surface', 'code')];
const ONLY = arg('only', 'all');
const SHOTS = arg('shots', null);

if (!existsSync(join(DIST, 'index.html'))) {
    console.error('e2e-composer: dist/index.html is missing — run `npm run build` first.');
    process.exit(1);
}
let chromium;
try {
    ({ chromium } = await import('playwright'));
} catch {
    console.error('e2e-composer: playwright is not installed — run `npm install` then `npx playwright install chromium`.');
    process.exit(1);
}

// ── a synthetic chat that scrolls well past the viewport ────────────────────────────────────────────
// A decodable 48x48 PNG (two-tone), built with zlib — no image library. The user message in the edit scenario carries it.
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const pngChunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
};
const twoTonePng = () => {
    const w = 48, h = 48;
    const raw = Buffer.alloc((w * 3 + 1) * h);
    for (let y = 0; y < h; y += 1) {
        raw[y * (w * 3 + 1)] = 0;
        for (let x = 0; x < w; x += 1) {
            const inner = x >= 12 && x < 36 && y >= 12 && y < 36;
            const at = y * (w * 3 + 1) + 1 + x * 3;
            raw[at] = inner ? 0x33 : 0xdd; raw[at + 1] = inner ? 0x99 : 0x33; raw[at + 2] = inner ? 0xff : 0x33;
        }
    }
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
};
const SENT_IMAGE = 'data:image/png;base64,' + twoTonePng().toString('base64');

const MODEL = 'fake-model:latest';
const NOW = 1_790_000_000_000;
const PARAGRAPH = 'The agent reads the module, checks the handler for the retry path, and compares the result against the schema before it writes anything back to the store. ';
const buildConversation = (turns, { lastImage = false } = {}) => {
    const messages = [];
    let ts = NOW - turns * 60_000;
    for (let t = 0; t < turns; t += 1) {
        ts += 45_000;
        messages.push({ id: `u${t}`, role: 'user', content: `Question ${t}: what happens on the retry path?`, timestamp: ts, ...(lastImage && t === turns - 1 ? { images: [SENT_IMAGE] } : {}) });
        ts += 1_000;
        messages.push({ id: `a${t}`, role: 'assistant', model: MODEL, timestamp: ts, content: `Answer ${t}. ${PARAGRAPH.repeat(4)}\n\n${PARAGRAPH.repeat(3)}` });
    }
    return { id: 'conv-1', title: 'Composer test chat', createdAt: NOW - turns * 60_000, updatedAt: NOW, model: MODEL, projectRoot: '/Users/tester/proj', think: true, messages };
};
const buildDataset = (surface, options) => {
    const conv = buildConversation(30, options);
    if (surface === 'chat') { delete conv.projectRoot; return { chat: [conv] }; }
    if (surface === 'kanban') {
        conv.boardId = 'b1';
        conv.projectRoot = null;
        return { kanban_chats: [conv], kanban_boards: [{ id: 'b1', name: 'Test project', columns: [{ id: 'col1', name: 'To do', cards: [] }], createdAt: NOW - 1e7, updatedAt: NOW }] };
    }
    return { code_chats: [conv] };
};

// ── the fake desktop backend (db_* over local HTTP; a trimmed copy of e2e-long-conversation's) ──────
const startBackend = async (dataset) => {
    const domains = new Map();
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
                    result = dom ? [...dom.values()].sort((a, b) => b.meta.updatedAt - a.meta.updatedAt).map((entry) => JSON.stringify({ ...entry.meta, messageCount: entry.rows.size })) : [];
                    break;
                case 'db_get_all': result = dom ? [...dom.values()].map((entry) => JSON.stringify(entry.meta)) : []; break;
                case 'db_get': {
                    const entry = dom?.get(args.id);
                    if (entry) result = JSON.stringify({ ...entry.meta, messages: messagesOf(args.domain, args.id) });
                    break;
                }
                case 'db_get_tail': {
                    const entry = dom?.get(args.id);
                    if (!entry) break;
                    const all = seqsOf(entry.rows).map((seq) => ({ seq, message: JSON.parse(entry.rows.get(seq).content) }));
                    let start = Math.max(0, all.length - args.maxMessages);
                    while (start > 0 && all[start].message.role !== 'user') start -= 1; // snap back to a user row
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
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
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
await new Promise((resolve) => staticServer.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${staticServer.address().port}/`;

// The fake Ollama: model list + capabilities (vision on, so attaching an image is allowed) + a canned reply.
// The compaction pass's own request: its system prompt is the summarizer's.
const isCompactionRequest = (request) => request.messages?.some((m) => m.role === 'system' && String(m.content).startsWith('You compress a coding-assistant conversation'));
const installModel = async (context) => {
    const posted = [];
    // `holds.compaction`: the fake NEVER answers a summarization request (it just stays open) — so a test can click Stop
    // while the engine is blocked on it. Everything else is answered at once.
    const holds = { compaction: false };
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(body) });
    const caps = ['completion', 'tools', 'vision'];
    await context.route(/^http:\/\/(localhost|127\.0\.0\.1):11434\//, async (route) => {
        const { pathname } = new URL(route.request().url());
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
        // A 2xx without a `version` string is NOT Ollama (probeOllamaVersion), so the app would never load models.
        if (pathname === '/api/version') return json(route, { version: '0.12.6' });
        if (pathname === '/api/tags') return json(route, { models: [{ name: MODEL, model: MODEL, size: 1, details: { family: 'x', parameter_size: '7B' }, capabilities: caps }] });
        if (pathname === '/api/show') return json(route, { capabilities: caps, model_info: { 'general.architecture': 'x', 'x.context_length': 131072 }, details: { family: 'x' } });
        if (pathname === '/api/chat') {
            const request = JSON.parse(route.request().postData() ?? '{}');
            posted.push(request);
            if (holds.compaction && isCompactionRequest(request)) return new Promise(() => {}); // held open until the page aborts it
            const done = { model: MODEL, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', eval_count: 2, prompt_eval_count: 10 };
            const ndjson = JSON.stringify({ model: MODEL, message: { role: 'assistant', content: 'Acknowledged.' }, done: false }) + '\n' + JSON.stringify(done) + '\n';
            return route.fulfill({ status: 200, contentType: 'application/x-ndjson', headers: cors, body: ndjson });
        }
        return json(route, {});
    });
    return { posted, holds };
};

const CFG = {
    code: { scroller: '.code-chat-thread', unit: '.code-chat-messages .turn', composer: '.code-chat-composer .composer-input', composerBox: '.code-chat-composer' },
    chat: { scroller: '.messages-scroll', unit: '.messages-column .turn', composer: '.composer-wrap .composer-input', composerBox: '.composer-wrap .composer' },
    kanban: { scroller: '.kanban-chat-thread', unit: '.kanban-chat-messages > article.msg', composer: '.kanban-chat-composer .composer-input', composerBox: '.kanban-chat-composer' },
};

// ── soft checks: record everything, report at the end ───────────────────────────────────────────────
let passed = 0;
const failures = [];
const check = (cond, msg, detail = '') => {
    if (cond) { passed += 1; console.log(`  ✓ ${msg}`); }
    else { failures.push(`${msg}${detail ? ` — ${detail}` : ''}`); console.log(`  ✗ ${msg}${detail ? ` — ${detail}` : ''}`); }
};
const browser = await chromium.launch();

const open = async (surface, { collapsedKanban = false, dataset } = {}) => {
    const cfg = CFG[surface];
    const backend = await startBackend(dataset ?? buildDataset(surface));
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript(bridgeSource(backend.url));
    await context.addInitScript(({ s, collapsed }) => {
        try {
            localStorage.setItem('chatoss.code.openProject.v1', '/Users/tester/proj');
            if (s === 'kanban') localStorage.setItem('chatoss.kanban.activeBoard.v1', 'b1');
            if (s === 'kanban' && collapsed) localStorage.setItem('chatoss.kanban.chatPaneCollapsed.v1', '1');
        } catch { /* private mode */ }
    }, { s: surface, collapsed: collapsedKanban });
    const model = await installModel(context);
    const page = await context.newPage();
    const errors = [];
    const modelRequests = [];
    page.on('request', (r) => { if (/:11434\//.test(r.url())) modelRequests.push(`${r.method()} ${new URL(r.url()).pathname}`); });
    page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 300)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
    await page.goto(BASE + (surface === 'kanban' ? '?section=kanban' : ''));
    if (surface === 'chat') await page.getByRole('tab', { name: 'Chat', exact: true }).click();
    return { cfg, backend, context, page, errors, modelRequests, posted: model.posted, holds: model.holds };
};
const close = async ({ context, backend }) => { await context.close(); await backend.close(); };

// ── measurements ────────────────────────────────────────────────────────────────────────────────────
const geometry = (page, cfg) => page.evaluate(({ scroller }) => {
    const el = document.querySelector(scroller);
    return { top: Math.round(el.scrollTop), fromBottom: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight), client: el.clientHeight };
}, cfg);
const composerHeight = (page, cfg) => page.evaluate((sel) => Math.round(document.querySelector(sel).getBoundingClientRect().height), cfg.composer);
const jumpShown = async (page) => (await page.locator('.scroll-to-bottom-btn.is-visible').count()) > 0;
const wheelOverTranscript = async (page, cfg, dy) => {
    const box = await page.locator(cfg.scroller).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, dy);
    await page.waitForTimeout(150);
};
const settle = (page) => page.waitForTimeout(80);
// A bounded click that never kills the run: with no lightbox (an old build) every plain click would time out.
const tryClick = (locator, options = {}) => locator.click({ timeout: 2000, ...options }).catch(() => {});
const tryFocus = (locator) => locator.focus({ timeout: 2000 }).catch(() => {});
const LONG = Array.from({ length: 40 }, (_, i) => `line ${i} of a long pasted prompt`).join('\n');

// ── A. typing never moves the transcript ────────────────────────────────────────────────────────────
// `webkit` emulates the app's real runtime on macOS/Linux: WKWebView / WebKitGTK have NO scroll anchoring
// (Chromium — Windows' WebView2, and this test's engine — does, and it quietly undoes the scrollTop clamp that
// causes bug A, which is why the typing jump never reproduced in Chromium). Both variants must pass.
const scrollScenario = async (surface, { webkit }) => {
    console.log(`\n[${surface}] A. the transcript stays put while the composer grows, is typed in, shrinks and clears (${webkit ? 'WebKit-like: no scroll anchoring' : 'Chromium: native scroll anchoring'})`);
    const session = await open(surface);
    const { cfg, page } = session;
    await page.waitForSelector(cfg.unit, { timeout: 60_000 });
    if (webkit) await page.addStyleTag({ content: '*, *::before, *::after { overflow-anchor: none !important; }' });
    await page.waitForTimeout(400);
    const composer = page.locator(cfg.composer);

    // 🔴 A0. THE OS MUST NOT REWRITE WHAT IS TYPED (lib/plainTextEntry.ts). On macOS WKWebView the native
    // text checker capitalizes/corrects AS YOU TYPE, so `gideon-service` arrived as `Gideon-service`. There is
    // no webview-level switch — the fix is these four attributes on the field itself. Chromium never runs that
    // checker, so the ATTRIBUTES are all this engine can assert; they are also the whole fix.
    const traits = await composer.evaluate((el) => ({
        autocorrect: el.getAttribute('autocorrect'),
        autocapitalize: el.getAttribute('autocapitalize'),
        autocomplete: el.getAttribute('autocomplete'),
        spellcheck: el.getAttribute('spellcheck'),
    }));
    check(
        traits.autocorrect === 'off' && traits.autocapitalize === 'none' && traits.autocomplete === 'off' && traits.spellcheck === 'false',
        'A0. 🔴 the composer opts out of the OS text checker (no auto-capitalize / auto-correct)',
        JSON.stringify(traits),
    );

    const pinned = async (label) => {
        const g = await geometry(page, cfg);
        check(g.fromBottom <= 2, label, `${g.fromBottom}px from the bottom`);
        return g;
    };

    await pinned('A1. opens scrolled to the bottom (control)');
    check(!(await jumpShown(page)), 'A1. no jump-to-bottom button on open (control)');
    const rest = await composerHeight(page, cfg);

    await composer.click();
    await composer.fill(LONG);
    await settle(page);
    const maxed = await composerHeight(page, cfg);
    check(maxed > rest + 100, 'A2. a long prompt grows the composer toward its cap (precondition)', `${rest}px → ${maxed}px`);
    await pinned('A2. growing the composer keeps a pinned transcript pinned');

    await wheelOverTranscript(page, cfg, 100_000);
    await pinned('A3. scrolled to the very bottom by hand');
    check(!(await jumpShown(page)), 'A3. no jump-to-bottom button at the bottom');

    // THE REPORT: composer maxed, transcript at the bottom, start typing.
    let worst = 0;
    let jumped = false;
    let heightChanged = false;
    for (const ch of 'hello!') {
        await page.keyboard.type(ch);
        await settle(page);
        const g = await geometry(page, cfg);
        worst = Math.max(worst, g.fromBottom);
        if (await jumpShown(page)) jumped = true;
        if ((await composerHeight(page, cfg)) !== maxed) heightChanged = true;
    }
    check(worst <= 2, 'A4. 🔴 typing in a maxed-out composer does not move the transcript', `worst ${worst}px from the bottom`);
    check(!jumped, 'A4. 🔴 …and the jump-to-bottom button never appears');
    check(!heightChanged, 'A4. a maxed-out composer keeps its height while you type');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `e2e-composer-${surface}-typing-${webkit ? 'webkit' : 'chromium'}.png`) });

    // Shrinking: replace the text with a short 3-line one, then delete lines.
    await composer.fill('one\ntwo\nthree');
    await settle(page);
    await pinned('A5. shrinking the composer (long → 3 lines) keeps the transcript pinned');
    const three = await composerHeight(page, cfg);
    for (let i = 0; i < 6; i += 1) { await page.keyboard.press('Backspace'); await settle(page); }
    await pinned('A6. deleting lines one by one keeps the transcript pinned');
    check((await composerHeight(page, cfg)) < three, 'A6. the composer actually shrank as lines were deleted (precondition)');
    await composer.fill('');
    await settle(page);
    await pinned('A7. clearing the composer keeps the transcript pinned');
    check((await composerHeight(page, cfg)) <= rest + 2, 'A7. an emptied composer is back to one row', `${await composerHeight(page, cfg)}px vs ${rest}px`);
    // A shrink makes the browser CLAMP the scroller's scrollTop (it just got taller). The stick must survive that —
    // "at the bottom" right after a shrink proves nothing (a clamp lands there either way); what shows a stick that
    // was wrongly released is the NEXT growth, which a following transcript must keep pinned.
    await composer.fill(LONG);
    await settle(page);
    await pinned('A7. …and growing it again afterwards still keeps the transcript pinned (the shrinks did not release the stick)');
    await wheelOverTranscript(page, cfg, 100_000);
    await composer.fill('');
    await settle(page);

    // Control: someone reading UP the transcript must not be yanked to the bottom by typing.
    await composer.fill(LONG);
    await settle(page);
    await wheelOverTranscript(page, cfg, -900);
    const reading = await geometry(page, cfg);
    check(reading.fromBottom > 400, 'A8. (setup) scrolled well up the transcript', `${reading.fromBottom}px from the bottom`);
    for (const ch of 'abc') { await page.keyboard.type(ch); await settle(page); }
    const after = await geometry(page, cfg);
    check(Math.abs(after.top - reading.top) <= 2, 'A8. a reader scrolled up is NOT yanked by typing', `scrollTop ${reading.top} → ${after.top}`);
    // …nor when the composer itself GROWS or SHRINKS under them (the viewport-resize re-pin is for a transcript that
    // is being FOLLOWED; it must leave a reader alone — this is what exercises that guard).
    await composer.fill('one');
    await settle(page);
    await composer.fill(LONG);
    await settle(page);
    await composer.fill('');
    await settle(page);
    const resized = await geometry(page, cfg);
    check(Math.abs(resized.top - after.top) <= 2, 'A8. …nor by the composer shrinking, growing and clearing under them', `scrollTop ${after.top} → ${resized.top}`);

    const resizeLoops = session.errors.filter((e) => /ResizeObserver loop/i.test(e));
    check(resizeLoops.length === 0, 'A9. no "ResizeObserver loop" errors raised', resizeLoops[0] ?? '');
    const pageErrors = session.errors.filter((e) => !/ResizeObserver loop|Failed to load resource|ERR_/i.test(e));
    check(pageErrors.length === 0, 'A9. no page errors', pageErrors.slice(0, 2).join(' | '));
    await close(session);
};

// ── B. a composer never starts (or becomes) maxed out ───────────────────────────────────────────────
const collapsedScenario = async () => {
    console.log('\n[kanban] B. the chat composer is one row — including when its column was collapsed');
    const probe = (page) => composerHeight(page, CFG.kanban);

    // The reported path: the chat column was left collapsed (persisted), Kanban opens, the user shows chat.
    const collapsed = await open('kanban', { collapsedKanban: true });
    await collapsed.page.waitForSelector('.kanban-chat-composer .composer-input', { state: 'attached', timeout: 60_000 });
    await collapsed.page.waitForTimeout(500);
    // Sample the composer's height every frame while the column animates open: the END state must be one row, and the
    // frames in between (a narrow box whose placeholder wraps) must stay bounded — never the old 200px.
    await collapsed.page.evaluate((sel) => {
        window.__heights = [];
        const el = document.querySelector(sel);
        const tick = () => { window.__heights.push(Math.round(el.getBoundingClientRect().height)); if (window.__heights.length < 60) requestAnimationFrame(tick); };
        requestAnimationFrame(tick);
    }, CFG.kanban.composer);
    await collapsed.page.getByRole('button', { name: 'Show chat' }).click();
    await collapsed.page.waitForTimeout(600); // the 180ms column transition + a re-measure frame
    const frames = await collapsed.page.evaluate(() => window.__heights);
    const tallest = Math.max(...frames);
    console.log(`    (composer height per frame while the column opens, px: ${frames.join(' ')})`);
    // One row is ~25px. The width is only re-measured once it has settled, so NO frame of the animation may show
    // the wrapped-placeholder transient (that was a single 56px frame before the settle wait).
    check(tallest <= 30, 'B1. no frame of the opening animation shows more than one row', `tallest ${tallest}px across ${frames.length} frames: ${[...new Set(frames)].join(', ')}`);
    const reopened = await probe(collapsed.page);
    check(reopened <= 40, 'B1. 🔴 opening a collapsed chat column shows a ONE-row composer', `${reopened}px`);
    if (SHOTS) await collapsed.page.screenshot({ path: join(SHOTS, 'e2e-composer-kanban-reopened.png') });

    // Hide and show again, repeatedly (the toggle, or ⌘B).
    for (let i = 0; i < 3; i += 1) {
        await collapsed.page.getByRole('button', { name: 'Hide chat' }).click();
        await collapsed.page.waitForTimeout(300);
        await collapsed.page.getByRole('button', { name: 'Show chat' }).click();
        await collapsed.page.waitForTimeout(500);
    }
    const cycled = await probe(collapsed.page);
    check(cycled <= 40, 'B2. hiding and showing the column three times still leaves a one-row composer', `${cycled}px`);

    // …and it still grows with text and returns to one row when emptied.
    const input = collapsed.page.locator(CFG.kanban.composer);
    await input.click();
    await input.fill(LONG);
    await collapsed.page.waitForTimeout(150);
    check((await probe(collapsed.page)) > 120, 'B3. a long prompt still grows the composer');
    await input.fill('');
    await collapsed.page.waitForTimeout(150);
    check((await probe(collapsed.page)) <= 40, 'B3. and clearing it returns it to one row');
    await close(collapsed);

    // The ordinary path (control): never collapsed.
    const plain = await open('kanban');
    await plain.page.waitForSelector('.kanban-chat-composer .composer-input', { timeout: 60_000 });
    await plain.page.waitForTimeout(500);
    check((await probe(plain.page)) <= 40, 'B4. an ordinary Kanban open shows a one-row composer (control)', `${await probe(plain.page)}px`);
    await close(plain);
};

// ── C. an attached image can be enlarged, everywhere ────────────────────────────────────────────────
const imageScenario = async (surface) => {
    console.log(`\n[${surface}] C. a pasted image's thumbnail opens a full-screen lightbox`);
    const session = await open(surface);
    const { cfg, page } = session;
    await page.waitForSelector(cfg.unit, { timeout: 60_000 });
    await page.waitForTimeout(1500); // the model list + its /api/show capabilities load asynchronously

    await page.evaluate(async (sel) => {
        const canvas = document.createElement('canvas');
        canvas.width = 96; canvas.height = 96;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#d33'; ctx.fillRect(0, 0, 96, 96);
        ctx.fillStyle = '#39f'; ctx.fillRect(24, 24, 48, 48);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        const data = new DataTransfer();
        data.items.add(new File([blob], 'shot.png', { type: 'image/png' }));
        const el = document.querySelector(sel);
        el.focus();
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, cfg.composer);
    await page.waitForTimeout(300);
    // The "can't see images" hint flashes for ~3s — sample it NOW, before the wait below outlives it.
    const earlyNotes = await page.evaluate(() => [...document.querySelectorAll('.composer-note')].map((n) => n.textContent));
    const thumb = page.locator(`${cfg.composerBox} .attachment img`).first();
    await thumb.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
    const attached = (await thumb.count()) === 1;
    check(attached, 'C0. pasting an image attaches a thumbnail (precondition)', attached ? '' : `diag: ${JSON.stringify(await page.evaluate((sel) => ({ matches: document.querySelectorAll(sel).length, attachments: document.querySelectorAll('.attachment').length, active: document.activeElement && document.activeElement.className }), cfg.composer))} early notes: ${JSON.stringify(earlyNotes)} errors: ${JSON.stringify(session.errors.slice(0, 3))} model requests: ${JSON.stringify([...new Set(session.modelRequests)])}`);
    if (!attached) { await close(session); return; }

    const style = await thumb.evaluate((el) => ({ cursor: getComputedStyle(el).cursor, title: el.getAttribute('title'), src: el.getAttribute('src') }));
    check(style.cursor === 'zoom-in', 'C1. the thumbnail shows a zoom-in cursor', style.cursor);
    check(/full screen/i.test(style.title ?? ''), 'C1. and a "View full screen" tooltip', String(style.title));

    // Soft interactions: with no lightbox (an old build) every click below would time out and kill the run, so
    // each one is bounded and the checks simply record the failure.
    const lightboxCount = () => page.locator('.lightbox').count();
    await tryClick(thumb);
    await page.waitForTimeout(150);
    check((await page.locator('.lightbox .lightbox-img').count()) === 1, 'C2. 🔴 clicking the thumbnail opens the lightbox');
    const shown = await page.locator('.lightbox .lightbox-img').first().getAttribute('src', { timeout: 1000 }).catch(() => null);
    check(shown !== null && shown === style.src, 'C2. showing that very image', shown ? `${shown.slice(0, 30)}…` : 'no lightbox');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `e2e-composer-${surface}-lightbox.png`) });

    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    check((await lightboxCount()) === 0, 'C3. Escape closes it');

    await tryClick(thumb);
    await page.waitForTimeout(100);
    const reopened = (await lightboxCount()) === 1;
    await tryClick(page.locator('.lightbox'), { position: { x: 8, y: 8 } });
    await page.waitForTimeout(100);
    check(reopened && (await lightboxCount()) === 0, 'C4. it re-opens, and clicking the backdrop closes it');

    await tryClick(thumb);
    await page.waitForTimeout(100);
    await tryClick(page.locator('.lightbox .lightbox-close'));
    await page.waitForTimeout(100);
    check((await page.locator('.lightbox .lightbox-img').count()) === 0 && (await lightboxCount()) === 0, 'C5. the × button closes it');

    await page.locator(`${cfg.composerBox} .attachment-remove`).first().click();
    await page.waitForTimeout(100);
    check((await page.locator(`${cfg.composerBox} .attachment img`).count()) === 0, 'C6. the thumbnail\'s own × still just removes it');
    check((await page.locator('.lightbox').count()) === 0, 'C6. …without opening the lightbox');
    const errs = session.errors.filter((e) => !/Failed to load resource|ERR_|ResizeObserver loop/i.test(e));
    check(errs.length === 0, 'C7. no page errors', errs.slice(0, 2).join(' | '));
    await close(session);
};


// ── E. a lightbox opened from the EDIT-and-resend box leaves the edit alone ───────────────────────────
// The edit box cancels itself on any mousedown outside it and on Escape from its own textarea. The lightbox is
// outside it (a sibling of the transcript), so closing the lightbox used to risk discarding what the user typed.
const editLightboxScenario = async (surface) => {
    console.log(`\n[${surface}] E. a lightbox opened from the edit-and-resend box does not cancel the edit`);
    const session = await open(surface, { dataset: buildDataset(surface, { lastImage: true }) });
    const { cfg, page } = session;
    await page.waitForSelector(cfg.unit, { timeout: 60_000 });
    await page.waitForTimeout(1500);

    await page.locator('article.msg.user .msg-bubble').last().scrollIntoViewIfNeeded();
    // The padding corner — the bubble's own click (open the edit), not its image thumbnail's (which zooms).
    await tryClick(page.locator('article.msg.user .msg-bubble').last(), { position: { x: 3, y: 3 } });
    const edit = page.locator('article.msg.user.editing');
    await edit.waitFor({ timeout: 8000 }).catch(() => {});
    const editing = (await edit.count()) === 1;
    check(editing, 'E0. clicking a sent message opens the edit-and-resend box (precondition)');
    if (!editing) { await close(session); return; }
    const box = edit.locator('.composer-input');
    const thumb = edit.locator('.attachment img').first();
    check((await thumb.count()) === 1, 'E0. …carrying the message\'s image as a thumbnail (precondition)');
    await tryClick(box);
    await page.keyboard.press('End');
    await page.keyboard.type(' EDITED');
    const stillEditing = async () => (await edit.count()) === 1 && (await box.inputValue()).includes('EDITED');

    await tryClick(thumb);
    await page.waitForTimeout(150);
    check((await page.locator('.lightbox .lightbox-img').count()) === 1, 'E1. the edit box\'s thumbnail opens the lightbox');

    await tryClick(page.locator('.lightbox'), { position: { x: 8, y: 8 } });
    await page.waitForTimeout(150);
    check((await page.locator('.lightbox').count()) === 0, 'E2. clicking the backdrop closes the lightbox');
    check(await stillEditing(), '🔴 E2. …and the edit (with the text typed into it) is still open');

    await tryClick(thumb);
    await page.waitForTimeout(100);
    await tryClick(page.locator('.lightbox .lightbox-close'));
    await page.waitForTimeout(150);
    check((await page.locator('.lightbox').count()) === 0 && (await stillEditing()), 'E3. the × button closes the lightbox and leaves the edit open');

    // The reviewer's case: keyboard focus stays IN the edit textarea while the lightbox is up. One Escape must close
    // the lightbox ONLY — it used to reach the textarea's own Escape handler too and discard the edit.
    await tryClick(thumb);
    await page.waitForTimeout(100);
    await tryFocus(box);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    check((await page.locator('.lightbox').count()) === 0, 'E4. Escape closes the lightbox even with focus in the edit box');
    check(await stillEditing(), '🔴 E4. …and that ONE Escape did not also discard the edit');

    // Control: with no lightbox up, Escape in the edit box still cancels the edit (the capture handler is only
    // registered while a lightbox is mounted, so it cannot swallow this).
    await tryFocus(box);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    check((await edit.count()) === 0, 'E5. with no lightbox, Escape still cancels the edit as before (control)');

    const errs = session.errors.filter((e) => !/Failed to load resource|ERR_|ResizeObserver loop/i.test(e));
    check(errs.length === 0, 'E6. no page errors', errs.slice(0, 2).join(' | '));
    await close(session);
};

// ── F. a composer with text re-fits when its WIDTH changes ──────────────────────────────────────────
// The width ResizeObserver (settled before it measures) is what keeps a composer's height right when the pane or
// window resizes. Without it the height stays whatever it was measured at: too tall once the box widens (a
// blank band under the text), or clipped once it narrows (the last lines scroll out of sight).
const refitScenario = async (surface) => {
    console.log(`\n[${surface}] F. the composer re-fits its text when its width changes`);
    const session = await open(surface);
    const { cfg, page } = session;
    await page.waitForSelector(cfg.unit, { timeout: 60_000 });
    await page.waitForTimeout(800);
    const composer = page.locator(cfg.composer);
    await composer.click();
    // ~330 characters on ONE line: wraps to a few lines at a normal width, to many more when narrow.
    await composer.fill('The agent reads the module and checks the retry path against the schema before it writes anything back. '.repeat(3));
    await settle(page);
    // How far the box is from its natural height: measured the way the hook measures (collapse, read, restore).
    const fit = () => page.evaluate((sel) => {
        const el = document.querySelector(sel);
        const before = el.style.height;
        el.style.height = 'auto';
        const natural = Math.min(el.scrollHeight, 200);
        el.style.height = before;
        return { height: Math.round(el.getBoundingClientRect().height), natural };
    }, cfg.composer);
    const setBoxWidth = (width) => page.evaluate(({ sel, width }) => { document.querySelector(sel).style.width = width; }, { sel: cfg.composerBox, width });

    const wide = await fit();
    check(Math.abs(wide.height - wide.natural) <= 2, 'F1. the box fits its text at the normal width', `${wide.height}px vs natural ${wide.natural}px`);

    await setBoxWidth('300px');
    await page.waitForTimeout(500);
    const narrow = await fit();
    check(narrow.natural > wide.natural, 'F2. (precondition) the same text needs more lines when the box narrows', `${wide.natural} → ${narrow.natural}`);
    check(Math.abs(narrow.height - narrow.natural) <= 2, '🔴 F2. …and the box GREW to fit them (no clipped lines)', `${narrow.height}px vs natural ${narrow.natural}px`);

    await setBoxWidth('');
    await page.waitForTimeout(500);
    const back = await fit();
    check(Math.abs(back.height - back.natural) <= 2, '🔴 F3. …and shrank back when the box widened again (no blank band)', `${back.height}px vs natural ${back.natural}px`);
    check(Math.abs(back.height - wide.height) <= 2, 'F3. …to exactly the height it had before', `${wide.height} → ${back.height}`);
    const loops = session.errors.filter((e) => /ResizeObserver loop/i.test(e));
    check(loops.length === 0, 'F4. no "ResizeObserver loop" errors raised', loops[0] ?? '');
    await close(session);
};

// ── G. a draft is never left clipped during a CONTINUOUS width change ────────────────────────────────
// The width observer waits for the width to settle before it measures (an empty box's placeholder wraps transiently
// while a column animates open). A box with TEXT must not wait: dragging a window or a pane splitter changes the
// width every frame, and a settle-only observer never measured until the drag paused — the draft stayed clipped.
const dragScenario = async (surface) => {
    console.log(`\n[${surface}] G. dragging the width with a multi-line draft never leaves the text clipped`);
    const session = await open(surface);
    const { cfg, page } = session;
    await page.waitForSelector(cfg.unit, { timeout: 60_000 });
    await page.waitForTimeout(800);
    const composer = page.locator(cfg.composer);
    await composer.click();
    await composer.fill('The agent reads the module and checks the retry path against the schema before it writes anything back. '.repeat(2));
    await settle(page);
    // 70 frames, a NEW width on every one (700 → 340 → 700px): sample how much of the text the box is hiding each frame.
    const frames = await page.evaluate(({ sel, boxSel }) => new Promise((resolve) => {
        const ta = document.querySelector(sel);
        const box = document.querySelector(boxSel);
        const N = 70;
        const out = [];
        let i = 0;
        const tick = () => {
            box.style.width = `${Math.round(700 - 360 * Math.sin(Math.PI * (i / (N - 1))))}px`;
            out.push({ client: ta.clientHeight, scroll: ta.scrollHeight });
            i += 1;
            if (i < N) requestAnimationFrame(tick); else resolve(out);
        };
        requestAnimationFrame(tick);
    }), { sel: cfg.composer, boxSel: cfg.composerBox });
    // Hidden text, ignoring frames pinned at the 200px cap (clipping there is by design).
    const hidden = frames.map((f) => (f.client < 199 ? Math.max(0, f.scroll - f.client) : 0));
    const clippedFrames = hidden.filter((h) => h > 2).length;
    const worst = Math.max(...hidden);
    console.log(`    (frames with clipped text: ${clippedFrames}/${frames.length}, worst ${worst}px hidden)`);
    // Measured: the per-frame behaviour clips 1-4 of 70 frames (worst ~23px, the one-frame lag); a settle-only observer clips all 70.
    check(clippedFrames <= 20 && worst <= 50, '🔴 G1. the draft is not left clipped for most of the drag (the box follows the text as the width changes)', `${clippedFrames}/${frames.length} frames clipped, worst ${worst}px`);

    await page.waitForTimeout(500);
    const end = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        const before = el.style.height;
        el.style.height = 'auto';
        const natural = Math.min(el.scrollHeight, 200);
        el.style.height = before;
        return { height: Math.round(el.getBoundingClientRect().height), natural };
    }, cfg.composer);
    check(Math.abs(end.height - end.natural) <= 2, 'G2. once the drag stops the box fits its text exactly', `${end.height}px vs natural ${end.natural}px`);
    const loops = session.errors.filter((e) => /ResizeObserver loop/i.test(e));
    check(loops.length === 0, 'G3. no "ResizeObserver loop" errors raised', loops[0] ?? '');
    await close(session);
};

// ── H. Stop cancels the BLOCKING pre-send summarization ──────────────────────────────────────────────
// A chat holding an ANSWERED giant paste: the next send is over budget, so the engine summarizes BEFORE sending, and
// that call blocks the turn. Stop used to be ignored until the summarization finished (a chat with one oversize paste
// newly reaches this path — it used to bail out with "nothing to compact"). The fake model holds the summarization
// open; Stop must abort it, end the turn as "Stopped.", send nothing, and leave nothing stuck.
const answeredPasteChat = (content) => ({
    code_chats: [{
        id: 'conv-1', title: 'Giant paste', createdAt: NOW - 1e6, updatedAt: NOW, model: MODEL, projectRoot: '/Users/tester/proj', think: true,
        messages: [
            { id: 'u1', role: 'user', content, timestamp: NOW - 5000 },
            { id: 'a1', role: 'assistant', model: MODEL, content: 'Read it — it is a long log.', timestamp: NOW - 4000 },
        ],
    }],
});
const stopDuringCompactionScenario = async () => {
    console.log('\n[code] H. Stop cancels the blocking pre-send summarization');
    const session = await open('code', { dataset: answeredPasteChat(pasteOf(800_000)) });
    const { page } = session;
    session.holds.compaction = true;
    const failed = [];
    page.on('requestfailed', (request) => { if (/\/api\/chat/.test(request.url())) failed.push(request.failure()?.errorText ?? ''); });
    await page.waitForSelector(CFG.code.unit, { timeout: 60_000 });
    await page.waitForTimeout(1500);
    const input = page.locator(CFG.code.composer);
    await input.click();
    await input.fill('And what else did the paste say?');
    await input.press('Enter');

    const started = await waitUntil(() => compactionCalls(session.posted).length === 1, 15_000);
    check(started, 'H1. sending after an answered giant paste starts a summarization first (and the fake model holds it open)');
    const turnRequests = () => session.posted.filter((request) => !isCompactionRequest(request));
    check(turnRequests().length === 0, 'H1. …and the follow-up itself has NOT been sent (the turn is blocked on the summary)');
    const stop = page.locator('.code-chat-composer .composer-send.stop');
    check((await stop.count()) === 1, 'H2. the composer shows Stop while the turn is blocked (precondition)');

    const t0 = Date.now();
    await tryClick(stop);
    const idle = await page.locator('.code-chat-composer .composer-send[title="Send"]').waitFor({ timeout: 4000 }).then(() => true).catch(() => false);
    check(idle, '🔴 H3. Stop ends the turn promptly even though the summarization never answers', `${Date.now() - t0}ms`);
    check(failed.some((e) => /ABORTED/i.test(e)), '🔴 H3. …by ABORTING the summarization request (not by waiting it out)', JSON.stringify(failed));
    check((await page.getByText('Stopped.').count()) >= 1, 'H4. the assistant bubble reads "Stopped." (not an empty, hung message)');
    check(turnRequests().length === 0, 'H4. …and the follow-up was never sent to the model');

    // Nothing may be left stuck: a manual /compact right after Stop is accepted (a second summarization request).
    session.holds.compaction = false;
    const again = page.locator(CFG.code.composer);
    await tryClick(again);
    await again.fill('/compact');
    await again.press('Enter');
    const accepted = await waitUntil(() => compactionCalls(session.posted).length === 2, 15_000);
    check(accepted, 'H5. a /compact right after Stop is accepted — the aborted pass left nothing stuck');
    await close(session);
};

// ── D. a chat whose ONE message is a giant paste can be compacted ───────────────────────────────────
// The owner's report: paste ~700k, stop the turn, "Compact" → "this chat is too short". Real engine, real
// gauge popover, real '/compact': the paste must be summarized (head AND tail reach the summarizer), the
// gauge must drop, and the NEXT request must carry the summary instead of the paste.
const PASTE_HEAD = 'PASTE-HEAD: here is the whole log';
const PASTE_MIDDLE = 'PASTE-MIDDLE-SHOULD-BE-CLIPPED';
const PASTE_TAIL = 'PASTE-TAIL: and the actual question is at the very end';
const pasteOf = (chars) => `${PASTE_HEAD}\n${'p'.repeat(chars / 2)}\n${PASTE_MIDDLE}\n${'p'.repeat(chars / 2)}\n${PASTE_TAIL}`;
const stoppedPasteChat = (content) => ({
    code_chats: [{
        id: 'conv-1', title: 'Giant paste', createdAt: NOW - 1e6, updatedAt: NOW, model: MODEL, projectRoot: '/Users/tester/proj', think: true,
        messages: [
            { id: 'u1', role: 'user', content, timestamp: NOW - 5000 },
            { id: 'a1', role: 'assistant', model: MODEL, content: '_Stopped._', timestamp: NOW - 4000 },
        ],
    }],
});
const rowTokens = (page, label) => page.evaluate((wanted) => {
    const li = [...document.querySelectorAll('.ctxpop-rows li')].find((row) => row.querySelector('.ctxpop-label')?.textContent === wanted);
    const text = li?.querySelector('.ctxpop-tokens')?.textContent.trim();
    const m = text?.match(/^([\d.]+)([kmb]?)$/);
    return m ? parseFloat(m[1]) * { '': 1, k: 1e3, m: 1e6, b: 1e9 }[m[2]] : null;
}, label);
const compactionCalls = (posted) => posted.filter(isCompactionRequest);
// Poll a Node-side condition (the fake model's recorded requests) — bounded, never throws.
const waitUntil = async (predicate, timeoutMs) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) { if (predicate()) return true; await new Promise((r) => setTimeout(r, 50)); }
    return predicate();
};

const compactScenario = async () => {
    console.log('\n[code] D. compacting a chat whose only big thing is ONE giant paste');
    const gauge = '.composer-hint__tokens';

    // Control: an ordinary (100k-char) paste in a two-message chat is still "too short" — and costs NO model call.
    const control = await open('code', { dataset: stoppedPasteChat(pasteOf(100_000)) });
    await control.page.waitForSelector(CFG.code.unit, { timeout: 60_000 });
    await control.page.waitForTimeout(1500);
    await control.page.locator(gauge).click();
    await control.page.locator('.ctxpop-compact-btn').click();
    await control.page.waitForTimeout(800);
    check((await control.page.getByText('too short for a summary').count()) === 1, 'D0. an ordinary paste in a short chat is still "too short for a summary" (control)');
    check(compactionCalls(control.posted).length === 0, 'D0. …and decided BEFORE any model call (nothing was sent)');
    await close(control);

    // The report: an 800k-char paste (~228k tokens), turn stopped, then Compact.
    const giant = await open('code', { dataset: stoppedPasteChat(pasteOf(800_000)) });
    const { page } = giant;
    await page.waitForSelector(CFG.code.unit, { timeout: 60_000 });
    await page.waitForTimeout(1500);
    await page.locator(gauge).click();
    const before = await rowTokens(page, 'Messages');
    check(before !== null && before > 200_000, 'D1. (precondition) the gauge counts the paste as over 200k tokens', `Messages ${before}`);
    check((await rowTokens(page, 'Compacted summary')) === null || (await rowTokens(page, 'Compacted summary')) === 0, 'D1. (precondition) nothing is compacted yet');

    await page.locator('.ctxpop-compact-btn').click();
    await page.waitForFunction(() => { const r = [...document.querySelectorAll('.ctxpop-rows li')].find((li) => li.querySelector('.ctxpop-label')?.textContent === 'Compacted summary'); return Boolean(r) && !document.querySelector('.ctxpop-compact-btn')?.disabled; }, null, { timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(400);
    check((await page.getByText('too short for a summary').count()) === 0, 'D2. 🔴 Compact does NOT answer "too short" for a giant paste');
    const calls = compactionCalls(giant.posted);
    check(calls.length === 1, 'D2. exactly one summarization request was made', `${calls.length}`);
    const sent = calls[0]?.messages?.find((m) => m.role === 'user')?.content ?? '';
    check(sent.includes(PASTE_HEAD) && sent.includes(PASTE_TAIL), 'D2. 🔴 the paste\'s beginning AND end reached the summarizer');
    check(!sent.includes(PASTE_MIDDLE) && sent.length < 70_000, 'D2. …clipped to a bounded slice, not 800k characters', `${sent.length} chars`);
    check(/characters omitted\]/.test(sent), 'D2. …with a counted truncation marker');
    const summary = await rowTokens(page, 'Compacted summary');
    const after = await rowTokens(page, 'Messages');
    check(summary !== null && summary > 0, 'D3. the gauge now shows a "Compacted summary" row', `${summary}`);
    // The gauge omits zero-token rows, so a "Messages" row that is GONE is the best outcome (nothing after the
    // anchor replays). The summary row being rendered above proves the popover itself is up — this cannot pass
    // by the popover being absent.
    check(after === null || after < 2_000, '🔴 D3. …and "Messages" fell from 200k+ to (almost) nothing', `${before} → ${after ?? 'row gone (0)'}`);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'e2e-composer-code-compacted.png') });

    // The NEXT request carries the summary instead of the paste.
    await page.keyboard.press('Escape');
    const input = page.locator(CFG.code.composer);
    await input.click();
    await input.fill('What was in that paste?');
    await input.press('Enter');
    await page.waitForFunction(() => document.body.innerText.includes('Acknowledged.'), null, { timeout: 30_000 }).catch(() => {});
    const turn = giant.posted.find((r) => r.messages?.some((m) => m.role === 'user' && String(m.content).includes('What was in that paste?')));
    check(Boolean(turn), 'D4. the follow-up reached the model');
    const flat = JSON.stringify(turn?.messages ?? []);
    // (True on ANY build — without compaction `fitToContext` trims the paste away — so this one and the size check
    // below prove the outcome, not the fix; the summary-in-system check after them is what only the fix satisfies.)
    check(!flat.includes(PASTE_HEAD) && !flat.includes(PASTE_TAIL), 'D4. the next request no longer replays the paste');
    check((turn?.messages?.[0]?.content ?? '').includes('Earlier conversation (compacted)'), 'D4. …it carries the compacted summary in the system message instead');
    check(flat.length < 60_000, 'D4. …and the whole request is small (also true pre-fix — trimmed)', `${flat.length} chars`);
    await close(giant);

    // The other entry point named in the report: the typed '/compact' command.
    const typed = await open('code', { dataset: stoppedPasteChat(pasteOf(800_000)) });
    await typed.page.waitForSelector(CFG.code.unit, { timeout: 60_000 });
    await typed.page.waitForTimeout(1500);
    const box = typed.page.locator(CFG.code.composer);
    await box.click();
    await box.fill('/compact');
    await box.press('Enter');
    await typed.page.waitForTimeout(3000);
    check(compactionCalls(typed.posted).length === 1, 'D5. typing /compact compacts the giant paste too (one summarization request)');
    check((await typed.page.getByText('too short for a summary').count()) === 0, 'D5. …and says nothing about "too short"');
    check(!(await box.inputValue()).includes('/compact'), 'D5. …and the command text is consumed, never sent as a message');
    await close(typed);
};

for (const surface of SURFACES) {
    if (ONLY === 'all' || ONLY === 'scroll') {
        await scrollScenario(surface, { webkit: true });
        await scrollScenario(surface, { webkit: false });
    }
}
if ((ONLY === 'all' || ONLY === 'collapsed') && SURFACES.includes('kanban')) await collapsedScenario();
for (const surface of SURFACES) {
    if (ONLY === 'all' || ONLY === 'image') await imageScenario(surface);
    if (ONLY === 'all' || ONLY === 'image' || ONLY === 'edit') await editLightboxScenario(surface);
}
for (const surface of SURFACES) {
    if (ONLY === 'all' || ONLY === 'refit') await refitScenario(surface);
    if (ONLY === 'all' || ONLY === 'drag') await dragScenario(surface);
}
if ((ONLY === 'all' || ONLY === 'compact') && SURFACES.includes('code')) await compactScenario();
if ((ONLY === 'all' || ONLY === 'compact' || ONLY === 'stop') && SURFACES.includes('code')) await stopDuringCompactionScenario();

await browser.close();
staticServer.close();
console.log(`\ne2e-composer — ${passed} passed, ${failures.length} failed`);
if (failures.length) {
    console.log('\nFAILED:');
    for (const f of failures) console.log(`  ✗ ${f}`);
    process.exit(1);
}
