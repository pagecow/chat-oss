// scripts/e2e-long-conversation.mjs — "a very long chat opens at once", end to end, against the BUILT
// bundle (dist/) in headless Chromium.
//
// WHY THIS EXISTS: opening a long conversation used to read every message from SQLite, parse them and
// MOUNT ALL OF THEM — on a 600-message chat that is ~21k DOM nodes and ~3.7s with the window frozen
// (the read itself was ~0.25s; markdown mounting was the rest). The fix has four moving parts — a
// display-only TAIL read from SQLite (`db_get_tail`), a RENDERING WINDOW over the transcript, manual
// scroll anchoring, and a saver baseline so a chat that was just read is not written straight back.
// The unit tests pin each part's arithmetic and wiring; nothing else clicks through the whole thing in
// a real layout engine, and "the preview jumped when the history arrived" or "scrolling up lost my
// place" are exactly the bugs that pass every unit test.
//
// The real app mounts in a plain browser with a FAKE desktop bridge (below): `window.__TAURI_INTERNALS__`
// whose `invoke` answers the `db_*` commands from an in-memory store served over local HTTP (so each
// "IPC" call is async and its payload is decoded on the page's main thread, like the real bridge). The
// model is a fake Ollama (page.route) so a real send runs through the real engine.
//
// Per surface (Code, Chat, Kanban) it asserts:
//   1. opening a 600-message chat mounts only the TAIL, scrolled to the bottom, newest message visible;
//   2. the full history landing in the background moves nothing (same window, still at the bottom);
//   3. scrolling up mounts earlier messages and the message you were reading does not move (≤ 3px);
//   4. every message is reachable, in order, and "Scroll to latest" still works;
//   5. nothing but META was written to the conversation — opening and scrolling never re-save a transcript.
// And for Code, with the full read deliberately held back so the send happens while ONLY the tail is on
// screen:
//   6. the request the model receives carries the WHOLE history, not the tail, and the stored
//      conversation is the original history + the new turn, byte for byte.
// And for Code, with a reply STREAMING in (a real streaming fake model):
//   7. it stays pinned to the bottom while it grows, holds perfectly still while you scroll up to read
//      (content grows BELOW you), never mounts earlier turns by itself, and finishes with the window intact.
// And the failure modes an independent review found (each one a real bug, each reproduced here):
//   8. Enter while the history is still loading does nothing visible-but-lost: the composer says so, the
//      text stays, no turn starts, the preview is inert — and after the load exactly ONE send goes through
//      (two used to run concurrently and the first prompt vanished from screen and disk);
//   9. a FAILED history read never reads as an empty chat: no row is deleted (it used to wipe the whole
//      transcript with no user action), the open flow retries, sending stays refused;
//  10. a click that clears an unread dot / moves a chat up the Recent order, made while another chat is
//      streaming (the saver is throttled), still reaches disk when that chat hydrates;
//  11. a chat deleted in another window while its read is in flight, then saved there again and so back as a
//      stub, opens normally (the settled read used to be replayed to it: "Loading this conversation…" forever).
// The fake database stores ROWS like db.rs (writes skip unchanged rows, `seq >= total` is trimmed, a gap is
// never filled), so "the prompt never reached disk" cannot hide behind a sparse array.
//
// Usage:   npm run build && node scripts/e2e-long-conversation.mjs                (assumes dist/ exists)
//          node scripts/e2e-long-conversation.mjs --surface=chat --turns=200
//          node scripts/e2e-long-conversation.mjs --only=failed                   (one scenario: surface|send|enter|failed|outlived|meta|stream)
//          node scripts/e2e-long-conversation.mjs --no-native-anchor              (simulate WebKit: no native scroll anchoring)
//          node scripts/e2e-long-conversation.mjs --dist=/path/to/other/dist      (e.g. an older build — it must FAIL on one without the fix)
//          node scripts/e2e-long-conversation.mjs --shots=/some/dir               (also save screenshots)
// Needs `npm install` (playwright devDependency) and a Chromium (`npx playwright install chromium`).
// Plain Node, no shell, no POSIX-only paths (AGENTS.md golden rule #9). Not part of the release gate — run
// it by hand after touching the transcript panes, useChat's open/hydrate flow, lib/db.ts's preload, or
// useStickToBottom.

import assert from 'node:assert/strict';
import http from 'node:http';
import { deflateSync } from 'node:zlib';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';

const ROOT = process.cwd();
const arg = (name, fallback) => {
    const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : fallback;
};
const DIST = arg('dist', join(ROOT, 'dist'));
const SURFACES = arg('surface', 'all') === 'all' ? ['code', 'chat', 'kanban'] : [arg('surface', 'code')];
const TURNS = Number(arg('turns', '300'));
const SHOTS = arg('shots', null);
const NO_NATIVE_ANCHOR = process.argv.includes('--no-native-anchor');

if (!existsSync(join(DIST, 'index.html'))) {
    console.error('e2e-long-conversation: dist/index.html is missing — run `npm run build` first.');
    process.exit(1);
}
let chromium;
try {
    ({ chromium } = await import('playwright'));
} catch {
    console.error('e2e-long-conversation: playwright is not installed — run `npm install` then `npx playwright install chromium`.');
    process.exit(1);
}

// ── a synthetic long conversation, shaped like a real Code chat ─────────────────────────────────────
// (byte profile measured on a real 133-message chat: visible text small; thinking / replayTurns /
//  screenshots / fileChanges heavy)
const prng = (seed) => {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};
const WORDS = 'the of to and in is that it for on with as agent project server client route handler component state store request response token session render build deploy config file folder branch commit merge review test fails passes error warning log output command shell package module import export function class type async await promise stream chunk buffer socket port host domain record certificate redirect webhook callback payload schema migration database table column index query result cache queue worker thread process signal exit timeout retry limit user prompt message reply notification relay installation repository permission scope secret key header cookie origin policy'.split(' ');
const word = (r) => WORDS[Math.floor(r() * WORDS.length)];
const sentence = (r, n) => {
    const s = Array.from({ length: n }, () => word(r)).join(' ');
    return s.charAt(0).toUpperCase() + s.slice(1) + '.';
};
const paragraph = (r, n) => Array.from({ length: n }, () => sentence(r, 8 + Math.floor(r() * 14))).join(' ');
const codeBlock = (r, lines) => '```ts\n' + Array.from({ length: lines }, (_, i) => `const ${word(r)}${i} = await ${word(r)}(${JSON.stringify(sentence(r, 3))});`).join('\n') + '\n```';
const markdown = (r, target) => {
    const parts = [];
    let size = 0;
    while (size < target) {
        const roll = r();
        const chunk =
            roll < 0.18 ? `## ${sentence(r, 4)}`
            : roll < 0.34 ? Array.from({ length: 3 + Math.floor(r() * 4) }, () => `- **${word(r)}** — ${sentence(r, 9)}`).join('\n')
            : roll < 0.5 ? codeBlock(r, 4 + Math.floor(r() * 14))
            : paragraph(r, 2 + Math.floor(r() * 4));
        parts.push(chunk);
        size += chunk.length;
    }
    return parts.join('\n\n');
};
// A decodable ~200KB PNG of noise (a pasted-screenshot stand-in), built with zlib — no image library.
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
};
const noisePng = (seed) => {
    const r = prng(seed);
    const w = 160, h = 160;
    const raw = Buffer.alloc((w * 3 + 1) * h);
    for (let y = 0; y < h; y += 1) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w * 3; x += 1) raw[y * (w * 3 + 1) + 1 + x] = Math.floor(r() * 256); }
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
};

const MODEL = 'fake-model:latest';
const NOW = 1_790_000_000_000;
const buildConversation = ({ id, title, turns, seed, now, heavy }) => {
    const r = prng(seed);
    const images = heavy ? [noisePng(1), noisePng(2), noisePng(3)] : [];
    const messages = [];
    let ts = now - turns * 60_000;
    const mid = () => `${ts}-${Math.floor(r() * 1e12).toString(16)}`;
    for (let t = 0; t < turns; t += 1) {
        ts += 45_000;
        const user = { id: mid(), role: 'user', content: paragraph(r, 1 + Math.floor(r() * 4)), timestamp: ts };
        if (images.length && r() < 0.08) user.images = ['data:image/png;base64,' + images[Math.floor(r() * images.length)].toString('base64')];
        messages.push(user);
        ts += 1_000;
        const agentic = r() < 0.4;
        const reply = {
            id: mid(), role: 'assistant', model: MODEL, timestamp: ts,
            content: (agentic ? Array.from({ length: 3 + Math.floor(r() * 8) }, () => `⚙ \`read_file\` — ${sentence(r, 5)}`).join('\n\n') + '\n\n' : '') + markdown(r, 600 + Math.floor(r() * 3500)),
        };
        if (heavy && r() < 0.7) { reply.thinking = markdown(r, 2_000 + Math.floor(r() * 30_000)); reply.thinkingMs = 3_000 + Math.floor(r() * 60_000); }
        if (heavy && agentic) reply.replayTurns = Array.from({ length: 2 + Math.floor(r() * 5) }, (_, i) => [
            { role: 'assistant', content: sentence(r, 12), tool_calls: [{ function: { name: 'read_file', arguments: { path: `src/f${i}.ts` } } }] },
            { role: 'tool', tool_name: 'read_file', content: markdown(r, 3_000 + Math.floor(r() * 8_000)) },
        ]).flat();
        reply.turnSummary = { durationMs: 20_000, filesChanged: 0, toolCalls: agentic ? 6 : 0, tokensUsed: 100_000, tokensEstimated: false };
        messages.push(reply);
    }
    return { id, title, createdAt: now - turns * 60_000, updatedAt: now, model: MODEL, projectRoot: '/Users/tester/proj', think: true, messages };
};
const buildDataset = (surface, turns = TURNS) => {
    const long = buildConversation({ id: 'conv-long', title: `LONG chat (${turns} turns)`, turns, seed: 11, now: NOW, heavy: true });
    const shorts = Array.from({ length: 4 }, (_, i) => buildConversation({ id: `conv-short-${i}`, title: `Short chat ${i}`, turns: 3 + i, seed: 100 + i, now: NOW - (i + 1) * 3_600_000, heavy: false }));
    const all = [long, ...shorts];
    if (surface === 'chat') { for (const c of all) delete c.projectRoot; return { chat: all }; }
    if (surface === 'kanban') {
        for (const c of all) { c.boardId = 'b1'; c.projectRoot = null; }
        return { kanban_chats: all, kanban_boards: [{ id: 'b1', name: 'Test project', columns: [{ id: 'col1', name: 'To do', cards: [] }], createdAt: NOW - 1e7, updatedAt: NOW }] };
    }
    return { code_chats: all };
};

// ── the fake desktop backend: db_* over local HTTP, mirroring src-tauri/src/db.rs ───────────────────
// 🔴 It stores ROWS exactly as db.rs does — a Map of seq → {role, content} per conversation, a write
// skips a row that did not change, `seq >= total` is trimmed, and a gap is NEVER filled. (An earlier
// version kept a sparse JS array: a user prompt that never reached disk read back as an empty slot,
// the length still matched, and a data-loss bug passed every check.)
const startBackend = async (dataset, { slowFullMs = 0, failFull = 0 } = {}) => {
    const domains = new Map();
    for (const [domain, items] of Object.entries(dataset)) {
        const byId = new Map();
        for (const item of items) {
            const { messages = [], ...meta } = structuredClone(item);
            byId.set(item.id, { meta, rows: new Map(messages.map((message, seq) => [seq, { role: message.role, content: JSON.stringify(message) }])) });
        }
        domains.set(domain, byId);
    }
    const writes = [];
    const seqsOf = (rows) => [...rows.keys()].sort((a, b) => a - b);
    const messagesOf = (domain, id) => {
        const entry = domains.get(domain)?.get(id);
        return entry ? seqsOf(entry.rows).map((seq) => JSON.parse(entry.rows.get(seq).content)) : [];
    };
    // Rows 0..n-1 all present? (db.rs never fills a gap, so a row that was never written shows up here.)
    const contiguous = (domain, id) => {
        const entry = domains.get(domain)?.get(id);
        return Boolean(entry) && seqsOf(entry.rows).every((seq, index) => seq === index);
    };
    let failuresLeft = failFull; // the first N full reads of conv-long answer null (a failed read)
    const putRows = (entry, messages) => {
        messages.forEach((message, seq) => {
            const content = JSON.stringify(message);
            if (entry.rows.get(seq)?.content !== content) entry.rows.set(seq, { role: message.role, content });
        });
        for (const seq of [...entry.rows.keys()]) if (seq >= messages.length) entry.rows.delete(seq);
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
            // A write to a domain the dataset did not seed (the app creates a blank chat, boards, …) makes it.
            if (args.domain && !domains.has(args.domain) && /^db_(upsert|upsert_messages|patch_meta)$/.test(cmd)) domains.set(args.domain, new Map());
            const dom = domains.get(args.domain);
            let result = null;
            let delay = 0;
            switch (cmd) {
                case 'db_get_flag': result = args.key === 'content_migrated' ? '2026-01-01' : null; break;
                case 'db_list':
                    result = dom ? [...dom.values()].sort((a, b) => b.meta.updatedAt - a.meta.updatedAt).map((entry) => JSON.stringify({ ...entry.meta, messageCount: entry.rows.size })) : [];
                    break;
                case 'db_get_all': result = dom ? [...dom.values()].map((entry) => JSON.stringify(entry.meta)) : []; break;
                case 'db_get': {
                    delay = slowFullMs;
                    const entry = dom?.get(args.id);
                    if (!entry) break;
                    if (args.id === 'conv-long' && failuresLeft > 0) { failuresLeft -= 1; break; } // a FAILED read: null
                    result = JSON.stringify({ ...entry.meta, messages: messagesOf(args.domain, args.id) });
                    break;
                }
                case 'db_get_tail': { // the same contract as db.rs get_tail: newest rows, snapped back to a user row
                    const entry = dom?.get(args.id);
                    if (!entry) break;
                    const newestFirst = [];
                    let bytes = 0, snap = 0, earliestIsUser = false;
                    for (const seq of seqsOf(entry.rows).reverse()) {
                        const over = newestFirst.length > 0 && (newestFirst.length >= args.maxMessages || bytes >= args.maxBytes);
                        if (over) { if (earliestIsUser || snap >= 24) break; snap += 1; }
                        const row = entry.rows.get(seq);
                        bytes += row.content.length;
                        earliestIsUser = row.role === 'user';
                        newestFirst.push({ seq, message: JSON.parse(row.content) });
                    }
                    newestFirst.reverse();
                    result = JSON.stringify({ total: entry.rows.size, startSeq: newestFirst[0]?.seq ?? 0, messages: newestFirst.map((row) => row.message) });
                    break;
                }
                case 'db_upsert': {
                    const { messages, ...meta } = JSON.parse(args.data);
                    const entry = dom.get(args.id) ?? { meta: {}, rows: new Map() };
                    entry.meta = meta;
                    dom.set(args.id, entry);
                    if (Array.isArray(messages)) putRows(entry, messages);
                    writes.push({ cmd, id: args.id, messages: messages?.length });
                    break;
                }
                case 'db_upsert_messages': {
                    const entry = dom?.get(args.id);
                    if (entry) {
                        const { messages: ignored, ...meta } = JSON.parse(args.item);
                        entry.meta = meta;
                        for (const row of args.messages) if (entry.rows.get(row.seq)?.content !== row.content) entry.rows.set(row.seq, { role: row.role, content: row.content });
                        for (const seq of [...entry.rows.keys()]) if (seq >= args.total) entry.rows.delete(seq);
                    }
                    writes.push({ cmd, id: args.id, changed: args.messages.map((row) => row.seq), total: args.total });
                    break;
                }
                case 'db_patch_meta': { const entry = dom?.get(args.id); if (entry) { const { messages: ignored, ...patch } = JSON.parse(args.patch); Object.assign(entry.meta, patch); } writes.push({ cmd, id: args.id }); break; }
                case 'db_delete': dom?.delete(args.id); writes.push({ cmd, id: args.id }); break;
                default: break;
            }
            setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result)); }, delay);
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
        url: `http://127.0.0.1:${server.address().port}`,
        writes,
        messagesOf,
        contiguous,
        metaOf: (domain, id) => domains.get(domain)?.get(id)?.meta,
        close: () => new Promise((resolve) => server.close(resolve)),
    };
};
// Injected before any app code: the Tauri internals the app probes for, plus phase timers.
const bridgeSource = (serverUrl) => `(() => {
  const SERVER = ${JSON.stringify(serverUrl)};
  window.__fullReads = 0;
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
        const out = await r.json();
        if (cmd === 'db_get' && typeof out === 'string' && out.length > 200000) window.__fullReads += 1;
        return out;
      }
      // Remember who listens to what, so a scenario can deliver an event (the cross-window content-changed).
      // (No backticks in here: this whole block is a template literal.)
      if (cmd === 'plugin:event|listen') { (window.__listeners ||= []).push({ event: args && args.event, handler: args && args.handler }); return 1; }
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

const CFG = {
    code: { domain: 'code_chats', scroller: '.code-chat-thread', unit: '.code-chat-messages .turn', composer: '.code-chat-composer .composer-input', send: '.code-chat-composer .composer-send', maxTail: 24, turnUnits: true },
    chat: { domain: 'chat', scroller: '.messages-scroll', unit: '.messages-column .turn', composer: '.composer-wrap .composer-input', send: '.composer-wrap .composer-send', maxTail: 24, turnUnits: true },
    kanban: { domain: 'kanban_chats', scroller: '.kanban-chat-thread', unit: '.kanban-chat-messages > article.msg', composer: '.kanban-chat-composer .composer-input', send: '.kanban-chat-composer .composer-send', maxTail: 48, turnUnits: false },
};

let checks = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); checks += 1; console.log(`  ✓ ${msg}`); };
const norm = (text) => text.replace(/[^A-Za-z0-9]+/g, '');
const PROMPT = 'Please continue with the next step.';
const browser = await chromium.launch();

const openChat = async (surface, { slowFullMs = 0, failFull = 0, turns = TURNS, mutate } = {}) => {
    const cfg = CFG[surface];
    const dataset = buildDataset(surface, turns);
    mutate?.(dataset);
    const original = structuredClone(dataset[cfg.domain][0]);
    const backend = await startBackend(dataset, { slowFullMs, failFull });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript(bridgeSource(backend.url));
    await context.addInitScript((s) => {
        try {
            localStorage.setItem('chatoss.code.openProject.v1', '/Users/tester/proj');
            if (s === 'kanban') localStorage.setItem('chatoss.kanban.activeBoard.v1', 'b1');
        } catch { /* private mode */ }
    }, surface);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 300)));
    return { cfg, original, backend, context, page, errors };
};

// The fake model server. Every call the app makes to the default Ollama host lands here: model list,
// capabilities, and /api/chat — answered at once ("Acknowledged."), or, with `streamMs`, streamed
// chunk by chunk for the turn that carries `PROMPT_STREAM` (route.continue keeps the stream incremental;
// route.fulfill delivers its whole body at once).
const installModel = async (context, { streamMs = 0 } = {}) => {
    const posted = [];
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
    const done = { model: MODEL, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', eval_count: 5, prompt_eval_count: 5 };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
            res.writeHead(200, { ...cors, 'content-type': 'application/x-ndjson' });
            let i = 0;
            const timer = setInterval(() => {
                i += 1;
                if (i > 70) { clearInterval(timer); res.end(JSON.stringify(done) + '\n'); return; }
                res.write(JSON.stringify({ model: MODEL, message: { role: 'assistant', content: `Step ${i}: the agent reads the module and checks the handler for the retry path.\n\n` }, done: false }) + '\n');
            }, streamMs);
            res.on('close', () => clearInterval(timer)); // the RESPONSE closing — req 'close' fires as soon as the body is read
        });
    });
    if (streamMs) await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(body) });
    await context.route(/^http:\/\/(localhost|127\.0\.0\.1):11434\//, async (route) => {
        const { pathname } = new URL(route.request().url());
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
        if (pathname === '/api/tags') return json(route, { models: [{ name: MODEL, model: MODEL, size: 1, details: { family: 'x', parameter_size: '7B' }, capabilities: ['completion', 'tools'] }] });
        if (pathname === '/api/show') return json(route, { capabilities: ['completion', 'tools'], model_info: { 'general.architecture': 'x', 'x.context_length': 131072 }, details: { family: 'x' } });
        if (pathname === '/api/chat') {
            const request = JSON.parse(route.request().postData() ?? '{}');
            posted.push(request);
            const carriesStreamPrompt = request.messages?.some((m) => typeof m.content === 'string' && m.content.includes('Please go on'));
            if (streamMs && carriesStreamPrompt) return route.continue({ url: `http://127.0.0.1:${server.address().port}/api/chat` });
            const ndjson = JSON.stringify({ model: MODEL, message: { role: 'assistant', content: 'Acknowledged.' }, done: false }) + '\n' + JSON.stringify({ ...done, eval_count: 2, prompt_eval_count: 10 }) + '\n';
            return route.fulfill({ status: 200, contentType: 'application/x-ndjson', headers: cors, body: ndjson });
        }
        return json(route, {});
    });
    return { posted, close: () => server.close() };
};
const turnWith = (posted, text) => posted.find((r) => r.messages?.some((m) => typeof m.content === 'string' && m.content.includes(text)));

const run = async (surface) => {
    console.log(`\n[${surface}] a ${TURNS * 2}-message chat`);
    const { cfg, original, backend, context, page, errors } = await openChat(surface);
    const geometry = () => page.evaluate(({ scroller, unit }) => {
        const el = document.querySelector(scroller);
        return { top: el.scrollTop, fromBottom: el.scrollHeight - el.scrollTop - el.clientHeight, units: document.querySelectorAll(unit).length };
    }, cfg);
    const probe = () => page.evaluate(({ scroller, unit }) => {
        const box = document.querySelector(scroller).getBoundingClientRect();
        for (const u of document.querySelectorAll(unit)) {
            const r = u.getBoundingClientRect();
            if (r.bottom > box.top + 40) return { text: u.textContent.slice(0, 90), offset: Math.round(r.top - box.top) };
        }
        return null;
    }, cfg);

    await page.goto(BASE + (surface === 'kanban' ? '?section=kanban' : ''));
    if (surface === 'chat') await page.getByRole('tab', { name: 'Chat', exact: true }).click();
    await page.waitForSelector(cfg.unit, { timeout: 60_000 });
    if (NO_NATIVE_ANCHOR) await page.addStyleTag({ content: '*, *::before, *::after { overflow-anchor: none !important; }' });

    console.log('1. open: only the tail is mounted, at the bottom');
    const total = cfg.turnUnits ? TURNS : original.messages.length;
    const opened = await geometry();
    ok(opened.units >= 3 && opened.units <= cfg.maxTail, `only the tail is mounted (${opened.units} of ${total})`);
    ok(opened.fromBottom <= 2, 'scrolled to the bottom');
    const last = norm(original.messages.at(-1).content).slice(-40);
    ok(norm(await page.locator(cfg.unit).last().innerText()).includes(last), 'the newest message is on screen');

    console.log('2. the full history lands in the background and moves nothing');
    await page.waitForFunction(() => window.__fullReads >= 1, null, { timeout: 30_000 });
    await page.waitForTimeout(800);
    const landed = await geometry();
    ok(landed.units === opened.units && landed.fromBottom <= 2, `same window, still at the bottom (${opened.units} → ${landed.units} units, ${landed.fromBottom}px from bottom)`);

    console.log('3. scrolling up mounts earlier messages and keeps your place');
    let steps = 0, worst = 0;
    for (let i = 0; i < 60; i += 1) {
        const before = await probe();
        const beforeGeo = await geometry();
        await page.mouse.move(700, 450);
        await page.mouse.wheel(0, -900);
        await page.waitForTimeout(180);
        const afterGeo = await geometry();
        if (afterGeo.units > beforeGeo.units) {
            steps += 1;
            const where = await page.evaluate(({ scroller, unit, text }) => {
                const box = document.querySelector(scroller).getBoundingClientRect();
                for (const u of document.querySelectorAll(unit)) if (u.textContent.startsWith(text)) return Math.round(u.getBoundingClientRect().top - box.top);
                return null;
            }, { ...cfg, text: before.text });
            if (where !== null) worst = Math.max(worst, Math.abs(where - (before.offset + Math.min(900, beforeGeo.top))));
        }
    }
    ok(steps >= 1, `scrolling up mounted earlier messages (${steps} steps)`);
    ok(worst <= 3, `the message you were reading did not move when a step mounted (worst drift ${worst}px${NO_NATIVE_ANCHOR ? ', native anchoring off' : ''})`);

    console.log('4. every message is reachable, in order');
    for (let guard = 0; guard < 600; guard += 1) {
        const geo = await geometry();
        if (geo.units >= total && geo.top <= 2) break;
        await page.mouse.wheel(0, -4000);
        await page.waitForTimeout(40);
    }
    ok((await geometry()).units === total, `all ${total} are mountable by scrolling`);
    ok(norm(await page.locator(cfg.unit).first().innerText()).includes(norm(original.messages[0].content).slice(0, 40)), 'the very first message is at the top');
    await page.locator('.scroll-to-bottom-btn.is-visible').click({ timeout: 5000 });
    await page.waitForTimeout(300);
    ok((await geometry()).fromBottom <= 4, '"Scroll to latest" still works');

    console.log('5. opening and scrolling wrote nothing but meta');
    ok(JSON.stringify(backend.messagesOf(cfg.domain, 'conv-long')) === JSON.stringify(original.messages), 'the stored transcript is byte-identical');
    const touching = backend.writes.filter((w) => w.id === 'conv-long');
    ok(touching.every((w) => w.cmd === 'db_patch_meta' || (w.cmd === 'db_upsert_messages' && w.changed.length === 0)), `only meta writes touched the chat (${JSON.stringify(touching)})`);
    ok(errors.length === 0, `no page errors (${errors.slice(0, 2).join(' | ')})`);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `e2e-long-${surface}.png`) });
    await context.close();
    await backend.close();
};

// What a finished send must have left on disk: the original rows UNTOUCHED, then the new user
// prompt at row N and the assistant reply at row N+1 — present, in order, with no gap.
const expectSavedTurn = (backend, cfg, original, prompt) => {
    const N = original.messages.length;
    const stored = backend.messagesOf(cfg.domain, 'conv-long');
    ok(backend.contiguous(cfg.domain, 'conv-long'), 'the stored rows are contiguous (no row was skipped)');
    ok(stored.length === N + 2, `the chat holds the original ${N} rows + the new turn (${stored.length})`);
    ok(JSON.stringify(stored.slice(0, N)) === JSON.stringify(original.messages), 'every earlier message survived byte for byte');
    ok(stored[N]?.role === 'user' && stored[N]?.content === prompt, 'the user\'s prompt itself reached disk (row N)');
    ok(stored[N + 1]?.role === 'assistant' && String(stored[N + 1]?.content).includes('Acknowledged.'), 'and so did the reply (row N+1)');
};

// A send while ONLY the tail is on screen must still carry the whole history — on every surface that
// can be sent from. (The Chat surface is where a prompt used to be dropped from disk.)
const sendDuringPreview = async (surface) => {
    console.log(`\n[${surface}] send while only the tail has loaded (the full read is held back 2s) — after the gate lifts`);
    // 120 turns: comfortably inside the fake model's context window, so the engine's own pre-send
    // trimming of the OLDEST messages (a long chat past the window loses its head — unchanged
    // behaviour) cannot be mistaken for a history that was cut down to the tail.
    const { cfg, original, backend, context, page, errors } = await openChat(surface, { slowFullMs: 2000, turns: 120 });
    const model = await installModel(context);
    await page.goto(BASE + (surface === 'kanban' ? '?section=kanban' : ''));
    if (surface === 'chat') await page.getByRole('tab', { name: 'Chat', exact: true }).click();
    await page.waitForSelector(cfg.unit, { timeout: 60_000 });
    ok((await page.evaluate(() => window.__fullReads)) === 0, 'the full read has NOT landed yet — only the tail is on screen');
    const composer = page.locator(cfg.composer);
    await composer.click();
    await composer.fill(PROMPT);
    await composer.press('Enter');
    // The composer REFUSES while the history is pending (see enterWhileLoading); once it lands the text is
    // still there and Enter sends.
    await page.waitForFunction(() => window.__fullReads >= 1, null, { timeout: 30_000 });
    await page.waitForTimeout(600);
    await composer.press('Enter');
    await page.waitForFunction(() => document.body.innerText.includes('Acknowledged.'), null, { timeout: 60_000 });
    await page.waitForTimeout(1500);

    const turn = turnWith(model.posted, PROMPT);
    ok(Boolean(turn), 'the app posted the turn to the model');
    const userMessages = turn.messages.filter((m) => m.role === 'user');
    const originalUsers = original.messages.filter((m) => m.role === 'user');
    ok(userMessages.length >= originalUsers.length, `the request carries the WHOLE history, not the tail (${userMessages.length} user messages; the chat has ${originalUsers.length} — a tail would be ~8)`);
    ok(userMessages.some((m) => m.content === originalUsers[0].content), "…including the chat's very first message");
    expectSavedTurn(backend, cfg, original, PROMPT);
    ok(errors.length === 0, `no page errors (${errors.slice(0, 2).join(' | ')})`);
    await context.close();
    model.close();
    await backend.close();
};

// Pressing Enter while the history is still being read must do NOTHING visible-but-lost: the composer says
// so, the text stays, no turn starts, and after the history lands exactly ONE send goes through. (Before
// the gate a second Enter during the wait started a second concurrent turn, and the first prompt vanished
// from the screen and from disk.)
const enterWhileLoading = async () => {
    console.log('\n[code] Enter while the history is still loading');
    const { cfg, original, backend, context, page, errors } = await openChat('code', { slowFullMs: 2500, turns: 60 });
    const model = await installModel(context);
    await page.goto(BASE);
    await page.waitForSelector(cfg.unit, { timeout: 60_000 });
    const composer = page.locator(cfg.composer);
    ok((await composer.getAttribute('placeholder')) === 'Loading this conversation…', 'the composer says the conversation is loading');
    ok(await page.locator(cfg.send).isDisabled(), 'and the Send button is disabled');
    await composer.click();
    await composer.fill(PROMPT);
    await composer.press('Enter');
    await composer.press('Enter');
    await page.waitForTimeout(900);
    ok(model.posted.length === 0, 'two Enters during the load started NO turn');
    ok((await composer.inputValue()) === PROMPT, 'and the typed text is still in the composer');
    ok(!(await page.locator(cfg.unit).last().innerText()).includes(PROMPT), 'and no half-sent bubble appeared');
    ok((await page.locator('.code-chat-messages').getAttribute('inert')) !== null, 'the preview is inert (not clickable, not focusable)');

    await page.waitForFunction(() => window.__fullReads >= 1, null, { timeout: 30_000 });
    await page.waitForTimeout(600);
    ok((await composer.getAttribute('placeholder')) !== 'Loading this conversation…', 'once loaded the composer is ready');
    ok((await page.locator('.code-chat-messages').getAttribute('inert')) === null, 'and the transcript is interactive again');
    await composer.press('Enter');
    await page.waitForFunction(() => document.body.innerText.includes('Acknowledged.'), null, { timeout: 60_000 });
    await page.waitForTimeout(1500);
    ok(model.posted.filter((r) => turnWith([r], PROMPT)).length === 1, 'exactly ONE turn carried the prompt');
    expectSavedTurn(backend, cfg, original, PROMPT);
    ok(errors.length === 0, `no page errors (${errors.slice(0, 2).join(' | ')})`);
    await context.close();
    model.close();
    await backend.close();
};

// A FAILED read of a chat's history must never be mistaken for an empty chat. It used to flip the chat to
// "loaded, no messages", and the saver's very next diff — with no user action at all — deleted every stored row.
const failedFullRead = async () => {
    console.log('\n[code] the full read of the history FAILS');
    const { cfg, original, backend, context, page, errors } = await openChat('code', { failFull: 2, turns: 60 });
    await installModel(context);
    await page.goto(BASE);
    await page.waitForSelector(cfg.unit, { timeout: 60_000 });
    await page.waitForTimeout(2000); // the first two reads fail (null): nothing may be touched meanwhile
    ok(backend.messagesOf(cfg.domain, 'conv-long').length === original.messages.length, `all ${original.messages.length} rows are still on disk after the failed reads`);
    ok(!backend.writes.some((w) => w.id === 'conv-long' && (w.cmd === 'db_upsert' || (w.cmd === 'db_upsert_messages' && (w.total !== original.messages.length || w.changed.length > 0)))), `and nothing wrote to the chat's rows (${JSON.stringify(backend.writes.filter((w) => w.id === 'conv-long'))})`);
    ok((await page.locator(cfg.composer).getAttribute('placeholder')) === 'Loading this conversation…', 'the chat stays "loading" — it is not presented as an empty chat');
    ok((await page.locator('.code-chat-welcome').count()) === 0, 'no empty welcome screen over a chat that has history');
    // …and the open flow keeps retrying: the third read succeeds.
    await page.waitForFunction(() => window.__fullReads >= 1, null, { timeout: 15_000 });
    await page.waitForTimeout(800);
    ok((await page.locator(cfg.composer).getAttribute('placeholder')) !== 'Loading this conversation…', 'the retry succeeded and the chat opened');
    ok(JSON.stringify(backend.messagesOf(cfg.domain, 'conv-long')) === JSON.stringify(original.messages), 'the stored transcript is byte-identical');
    ok(errors.length === 0, `no page errors (${errors.slice(0, 2).join(' | ')})`);
    await context.close();
    await backend.close();

    console.log('\n[code] …and keeps failing');
    const again = await openChat('code', { failFull: 1000, turns: 60 });
    await installModel(again.context);
    await again.page.goto(BASE);
    await again.page.waitForSelector(cfg.unit, { timeout: 60_000 });
    await again.page.waitForTimeout(6500); // past every retry
    ok(again.backend.messagesOf(cfg.domain, 'conv-long').length === again.original.messages.length, `all ${again.original.messages.length} rows are still on disk after every retry failed`);
    ok(!again.backend.writes.some((w) => w.id === 'conv-long' && (w.cmd === 'db_upsert' || (w.cmd === 'db_upsert_messages' && w.total !== again.original.messages.length))), 'and nothing ever asked to shrink the chat');
    ok(await again.page.locator(cfg.send).isDisabled(), 'sending stays refused (a turn on an empty history would answer without any context)');
    await again.context.close();
    await again.backend.close();
};

// A read that OUTLIVES its chat. The chat is deleted in another window while its full read is still in flight
// (the read then resolves into a state that no longer has it), and later comes back as a stub — the other
// window saved it again. The settled read used to be kept in the engine's in-flight map and replayed to the
// returning stub: no new read, no hydration applied, and the pane waited on "Loading this conversation…"
// until a reload. The chat must simply open.
const readOutlivesItsChat = async () => {
    console.log('\n[code] a chat that leaves while its read is in flight, then comes back');
    const { cfg, backend, context, page, errors } = await openChat('code', { slowFullMs: 2500, turns: 60 });
    await installModel(context);
    const fire = (payload) => page.evaluate((p) => {
        const listener = (window.__listeners || []).find((l) => l.event === 'content-changed');
        if (!listener) return 'no content-changed listener';
        window['_' + listener.handler]({ event: 'content-changed', id: 1, payload: p });
        return 'fired';
    }, payload);
    const titles = () => page.evaluate(() => [...document.querySelectorAll('.conversation-title')].map((e) => e.textContent));
    const LONG_TITLE = 'LONG chat (60 turns)';
    await page.goto(BASE);
    await page.waitForSelector(cfg.unit, { timeout: 60_000 });
    await page.waitForTimeout(500);
    ok((await fire({ domain: cfg.domain, upserted: [], deleted: ['conv-long'], source: 'other-window' })) === 'fired', 'another window deleted the chat while its full read was still in flight');
    await page.waitForTimeout(3300); // the read resolves into a state that no longer has the chat
    ok(!(await titles()).includes(LONG_TITLE), 'the chat is gone from the sidebar');
    ok((await fire({ domain: cfg.domain, upserted: ['conv-long'], deleted: [], source: 'other-window' })) === 'fired', 'then the other window saved it again');
    await page.waitForTimeout(3500);
    ok((await titles()).includes(LONG_TITLE), 'it is back in the sidebar (as a stub — its messages are not loaded)');
    await page.locator('.conversation-title', { hasText: LONG_TITLE }).first().click();
    const opened = await page.waitForFunction((sel) => document.querySelector(sel)?.getAttribute('placeholder') !== 'Loading this conversation…', cfg.composer, { timeout: 20_000 }).then(() => true, () => false);
    ok(opened, 'opening it loads its history (it is not stuck on "Loading this conversation…")');
    ok((await page.locator('.code-chat-messages').getAttribute('inert')) === null, 'and the transcript is interactive');
    ok(backend.messagesOf(cfg.domain, 'conv-long').length === 120 && backend.contiguous(cfg.domain, 'conv-long'), 'the stored transcript was not touched');
    ok(errors.length === 0, `no page errors (${errors.slice(0, 2).join(' | ')})`);
    await context.close();
    await backend.close();
};

// Meta changes made while the saver is THROTTLED (another chat is streaming) must still reach disk when the
// chat they belong to hydrates. A baseline that treated the hydrated object as "already saved" dropped them:
// the unread dot came back after a restart and the Recent order forgot the click.
const metaWhileThrottled = async () => {
    console.log('\n[code] opening an unread chat while another chat is streaming');
    const { cfg, backend, context, page, errors } = await openChat('code', {
        turns: 60,
        mutate: (dataset) => { dataset.code_chats.find((c) => c.id === 'conv-short-0').unread = true; },
    });
    const model = await installModel(context, { streamMs: 120 });
    await page.goto(BASE);
    await page.waitForSelector(cfg.unit, { timeout: 60_000 });
    await page.waitForFunction(() => window.__fullReads >= 1, null, { timeout: 30_000 });
    await page.waitForTimeout(600);
    const composer = page.locator(cfg.composer);
    await composer.click();
    await composer.fill('Please go on with the next step.');
    await composer.press('Enter');
    await page.waitForFunction(() => document.body.innerText.includes('Step 3:'), null, { timeout: 30_000 });
    ok(backend.metaOf(cfg.domain, 'conv-short-0').unread === true, 'the short chat is unread on disk before the click');
    await page.getByText('Short chat 0', { exact: true }).click(); // opens the unread stub while the turn streams
    await page.waitForTimeout(3500);
    ok(!backend.metaOf(cfg.domain, 'conv-short-0').unread, 'the unread flag it cleared reached disk');
    ok(typeof backend.metaOf(cfg.domain, 'conv-short-0').lastClickedAt === 'number', 'and so did the click that moves it to the top of the Recent order');
    ok(backend.messagesOf(cfg.domain, 'conv-short-0').length === 6 && backend.contiguous(cfg.domain, 'conv-short-0'), 'its messages were not touched');
    ok(errors.length === 0, `no page errors (${errors.slice(0, 2).join(' | ')})`);
    await context.close();
    model.close();
    await backend.close();
};

// A reply STREAMING into a windowed long chat: pinned while you are at the bottom, still while you read.
const streamWhileWindowed = async () => {
    console.log('\n[code] a reply streaming into the long chat');
    const { cfg, original, backend, context, page, errors } = await openChat('code', { turns: 120 });
    const model = await installModel(context, { streamMs: 120 });
    const geometry = () => page.evaluate(({ scroller, unit }) => {
        const el = document.querySelector(scroller);
        const turns = [...document.querySelectorAll(unit)];
        return { top: el.scrollTop, height: el.scrollHeight, fromBottom: el.scrollHeight - el.scrollTop - el.clientHeight, units: turns.length, first: (turns[0]?.textContent ?? '').slice(0, 60) };
    }, cfg);

    await page.goto(BASE);
    await page.waitForSelector(cfg.unit, { timeout: 60_000 });
    await page.waitForFunction(() => window.__fullReads >= 1, null, { timeout: 30_000 });
    await page.waitForTimeout(800);
    const before = await geometry();
    const composer = page.locator(cfg.composer);
    await composer.click();
    await composer.fill('Please go on with the next step.');
    await composer.press('Enter');
    await page.waitForFunction(() => document.body.innerText.includes('Step 3:'), null, { timeout: 30_000 });

    console.log('7a. pinned to the bottom while it streams');
    let worst = 0;
    const heights = [];
    for (let i = 0; i < 8; i += 1) { await page.waitForTimeout(150); const g = await geometry(); worst = Math.max(worst, g.fromBottom); heights.push(g.height); }
    ok(worst <= 3 && heights.at(-1) > heights[0], `pinned to the bottom while the reply grew (worst ${worst}px from bottom; scrollHeight ${heights[0]} → ${heights.at(-1)})`);
    const during = await geometry();
    ok(during.units === before.units + 1 && during.first === before.first, `the window did not move (${before.units} → ${during.units} turns: just the new one, same first turn)`);

    console.log('7b. scroll up to read while it keeps streaming');
    await page.mouse.move(700, 450);
    await page.mouse.wheel(0, -700);
    await page.waitForTimeout(250);
    const held = await geometry();
    ok(held.fromBottom > 300, `released the stick (${Math.round(held.fromBottom)}px above the bottom)`);
    const tops = [], heights2 = [];
    for (let i = 0; i < 6; i += 1) { await page.waitForTimeout(200); const g = await geometry(); tops.push(g.top); heights2.push(g.height); }
    const drift = Math.max(...tops.map((t) => Math.abs(t - held.top)));
    ok(drift <= 2 && heights2.at(-1) > heights2[0], `the view held still while the reply kept growing below you (drift ${drift}px; scrollHeight ${heights2[0]} → ${heights2.at(-1)})`);
    ok((await geometry()).units === during.units, 'and the stream mounted no earlier turns');

    console.log('7c. back to the live end; the stream finishes');
    await page.locator('.scroll-to-bottom-btn.is-visible').click({ timeout: 5000 });
    await page.waitForTimeout(300);
    ok((await geometry()).fromBottom <= 3, '"Scroll to latest" lands on the live end');
    await page.waitForTimeout(9000);
    const end = await geometry();
    ok(end.fromBottom <= 3 && end.units === before.units + 1 && end.first === before.first, `finished at the bottom with the window intact (${end.units} turns, ${end.fromBottom}px from bottom)`);
    await page.waitForTimeout(1500);
    const stored = backend.messagesOf(cfg.domain, 'conv-long');
    ok(backend.contiguous(cfg.domain, 'conv-long') && stored.length === original.messages.length + 2, 'the stored rows are contiguous: the original history + the new turn');
    ok(JSON.stringify(stored.slice(0, original.messages.length)) === JSON.stringify(original.messages), 'every earlier message survived byte for byte');
    ok(stored[original.messages.length]?.content === 'Please go on with the next step.', "and the prompt itself is on disk");
    ok(errors.length === 0, `no page errors (${errors.slice(0, 2).join(' | ')})`);
    await context.close();
    model.close();
    await backend.close();
};

// --only=surface|send|enter|failed|outlived|meta|stream runs one scenario (they are independent) — handy when
// mutation-checking a fix: break it, run just the scenario that guards it, expect a failure.
const ONLY = arg('only', null);
const wants = (name) => ONLY === null || ONLY === name;
try {
    if (wants('surface')) for (const surface of SURFACES) await run(surface);
    if (SURFACES.includes('code')) {
        if (wants('send')) await sendDuringPreview('code');
        if (wants('enter')) await enterWhileLoading();
        if (wants('failed')) await failedFullRead();
        if (wants('outlived')) await readOutlivesItsChat();
        if (wants('meta')) await metaWhileThrottled();
        if (wants('stream')) await streamWhileWindowed();
    }
    if (SURFACES.includes('chat') && wants('send')) await sendDuringPreview('chat');
    if (SURFACES.includes('kanban') && wants('send')) await sendDuringPreview('kanban');
    console.log(`\ne2e-long-conversation: ${checks} checks passed`);
} finally {
    await browser.close();
    staticServer.close();
}
