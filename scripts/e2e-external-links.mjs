// scripts/e2e-external-links.mjs — "clicking a link must never navigate ChatOSS", end to end, against the
// BUILT bundle (dist/) in headless Chromium.
//
// WHY THIS EXISTS: ChatOSS is one single-page app in one webview. If ANY `<a href="https://…">` click is
// left to the browser's default action, the webview itself navigates to that page — the whole ChatOSS UI is
// replaced by the website, WKWebView has no back button, and the user is stuck (reported 2026-10-22, from a
// link in a Code conversation). Links must open in the user's DEFAULT BROWSER instead. Each markdown
// renderer used to carry its own `ExternalLink` handler; nothing guaranteed that EVERY anchor did, so this
// drives the real app and clicks every kind of link, and also injects bare anchors that no component owns
// (what a future renderer, a raw-HTML card or a third-party widget would produce).
//
// The real app mounts in a plain browser with a FAKE desktop bridge (like e2e-long-conversation.mjs):
// `window.__TAURI_INTERNALS__.invoke` answers `db_*` from an in-memory store over local HTTP and RECORDS
// every `plugin:shell|open` call (that is what `openExternal` ends in) into `window.__opened`. External hosts
// are routed to a stub page, so a navigation is visible as the main frame leaving the app.
//
// Asserted for every external link (markdown link, bare URL, <angle> autolink, www., localhost, mailto, a
// scheme-less "example.com/x", an uppercase scheme, a link with a query + fragment, plus raw anchors with and
// without target=_blank, a click on a child element, a `download` link to another site, Cmd/Shift-click,
// middle-click) and window.open:
//   • the main frame does NOT navigate, the page is NOT silently reloaded (a window marker must survive — an
//     `<a href="">` reloads the app at the same URL, which a URL check cannot see) and no popup opens;
//   • the URL reaches the shell opener EXACTLY ONCE — for a markdown link BOTH the page-level guard (capture
//     phase) and the renderer's own onClick ask for it; openExternal drops the second (a mutation that removes
//     that filter makes every markdown-link case below read two opens). A target="_blank" link would ALSO be
//     opened by tauri-plugin-shell's own injected <body> listener, so that script is emulated below (verbatim)
//     and the guard must keep the click away from it.
// And for links that are NOT external: a #hash link still scrolls in place, a "ChatOSS.app/Contents/…" bundle
// path opens nothing (and does not navigate), an anchor with `download` to a data: URL is left alone, and a tool
// line's file path opens IN THE EDITOR (it used to be `<a href="">` and reload the app).
// And the .aip app frame (a real sandboxed iframe running the real appBridgeProxy.js): an external link is routed
// to openExternal.open and the frame never navigates — even when the link's own onclick, a card around it or a
// root-container listener STOPS PROPAGATION (the guard is in the capture phase); an app's own relative link,
// #hash link, a link whose target is its own <iframe name>, and a link marked data-chatoss-link="app" are left
// alone, and a click the app handles itself opens once.
//
// Usage:   npm run build && node scripts/e2e-external-links.mjs                (assumes dist/ exists)
//          node scripts/e2e-external-links.mjs --dist=/path/to/other/dist      (an older build — it must FAIL there)
// Needs `npm install` (playwright devDependency) and a Chromium (`npx playwright install chromium`).
// Plain Node, no shell, no POSIX-only paths (AGENTS.md golden rule #9). Not part of the release gate — run it
// by hand after touching link rendering, lib/externalLinks.ts, or main.tsx's desktop boot block.

import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';

const ROOT = process.cwd();
const arg = (name, fallback) => {
    const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : fallback;
};
const DIST = arg('dist', join(ROOT, 'dist'));
if (!existsSync(join(DIST, 'index.html'))) {
    console.error('e2e-external-links: dist/index.html is missing — run `npm run build` first.');
    process.exit(1);
}
let chromium;
try {
    ({ chromium } = await import('playwright'));
} catch {
    console.error('e2e-external-links: playwright is not installed — run `npm install` then `npx playwright install chromium`.');
    process.exit(1);
}

// ── the conversation: one assistant message that carries every flavour of link ───────────────────────
const MODEL = 'fake-model:latest';
const NOW = 1_790_000_000_000;
const LINKS_MD = [
    'Here are the links:',
    '',
    '1. [explicit](https://example.com/explicit)',
    '2. bare https://example.com/bare',
    '3. angle <https://example.com/angle>',
    '4. www www.example.com/www',
    '5. [localhost](http://localhost:3000/dev)',
    '6. [mail](mailto:hi@example.com)',
    '7. [noscheme](example.com/noscheme)',
    '8. [upper](HTTPS://example.com/upper)',
    '9. [query](https://example.com/a%20b?x=1&y=2#frag)',
    '10. [file](chatoss-file:///src/b.ts)',
    '11. [hash](#section)',
    '12. [bundle](ChatOSS.app/Contents/Info.plist)',
    '13. [bare](example.com)',
    '',
    '⚙ `read_file` — read `src/a.ts`',
].join('\n');
const conversation = {
    id: 'conv-links',
    title: 'Links',
    createdAt: NOW - 120_000,
    updatedAt: NOW,
    model: MODEL,
    projectRoot: '/Users/tester/proj',
    think: true,
    messages: [
        { id: 'u1', role: 'user', content: 'Show me some links.', timestamp: NOW - 60_000 },
        { id: 'a1', role: 'assistant', model: MODEL, content: LINKS_MD, timestamp: NOW - 59_000 },
    ],
};

// ── the fake desktop backend (db_* over local HTTP) ───────────────────────────────────────────────────
const startBackend = async () => {
    const { messages, ...meta } = conversation;
    const server = http.createServer((req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Headers', '*');
        if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
            const cmd = req.url.replace('/invoke/', '');
            const args = body ? JSON.parse(body) : {};
            const isCode = args.domain === 'code_chats';
            let result = null;
            switch (cmd) {
                case 'db_get_flag': result = args.key === 'content_migrated' ? '2026-01-01' : null; break;
                case 'db_list': result = isCode ? [JSON.stringify({ ...meta, messageCount: messages.length })] : []; break;
                case 'db_get_all': result = []; break;
                case 'db_get': result = isCode && args.id === conversation.id ? JSON.stringify({ ...meta, messages }) : null; break;
                default: break; // db_get_tail → null (the full read answers), writes → ignored
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(result));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
};
// NB: this whole block is a template literal — no backticks inside it, comments included.
const bridgeSource = (serverUrl) => `(() => {
  const SERVER = ${JSON.stringify(serverUrl)};
  window.__opened = [];
  window.__invokes = [];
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
      if (cmd === 'plugin:shell|open') { window.__opened.push(String(args && args.path)); return null; }
      if (cmd === 'plugin:event|listen') return 1;
      window.__invokes.push({ cmd: cmd, args: JSON.stringify(args === undefined ? null : args).slice(0, 300) });
      if (cmd === 'read_file' || cmd === 'read_file_in_project') return '// file contents';
      return null;
    },
  };
})();`;

// tauri-plugin-shell 2.3.5 injects THIS into every page of the packaged app (src/init-iife.js, verbatim): a click
// listener on <body> that opens every target="_blank" http(s)/mailto/tel link through plugin:shell|open — and never
// looks at defaultPrevented. Without it in the harness a double open of a _blank link is invisible.
const SHELL_PLUGIN_INIT = '!function(){"use strict";async function e(e,t={},n){return window.__TAURI_INTERNALS__.invoke(e,t,n)}function t(){document.querySelector("body")?.addEventListener("click",(function(t){let n=t.target;for(;n;){if(n.matches("a")){const r=n;""!==r.href&&["http://","https://","mailto:","tel:"].some((e=>r.href.startsWith(e)))&&"_blank"===r.target&&(e("plugin:shell|open",{path:r.href}),t.preventDefault());break}n=n.parentElement}}))}"function"==typeof SuppressedError&&SuppressedError,"complete"===document.readyState||"interactive"===document.readyState?t():window.addEventListener("DOMContentLoaded",t,!0)}();';

// ── a static server for dist/ ─────────────────────────────────────────────────────────────────────────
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

let checks = 0;
const failures = [];
const check = (cond, msg) => {
    checks += 1;
    if (cond) console.log(`  ✓ ${msg}`);
    else { failures.push(msg); console.log(`  ✗ ${msg}`); }
};

const backend = await startBackend();
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.addInitScript(bridgeSource(backend.url));
await context.addInitScript({ content: SHELL_PLUGIN_INIT });
await context.addInitScript(() => {
    try { localStorage.setItem('chatoss.code.openProject.v1', '/Users/tester/proj'); } catch { /* private mode */ }
});
// External hosts answer with a stub page (and nothing else may leave the machine).
const STUB = '<!doctype html><title>EXTERNAL</title><body>EXTERNAL PAGE</body>';
// Playwright tries the LAST-registered route first, so the catch-all goes in first.
await context.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => route.abort());
await context.route(/^https?:\/\/((www\.)?example\.com|localhost:3000)\//, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: STUB }));

const page = await context.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e.message).slice(0, 300)));
const mainNavs = [];
page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) mainNavs.push(frame.url()); });
let popups = 0;
context.on('page', (p) => { if (p !== page) { popups += 1; void p.close().catch(() => {}); } });

const load = async ({ fresh = false } = {}) => {
    await page.goto(BASE);
    if (fresh) {
        // Opening a file in the editor persists a layout (the right drawer) that changes the NEXT load: start clean.
        await page.evaluate(() => { localStorage.clear(); localStorage.setItem('chatoss.code.openProject.v1', '/Users/tester/proj'); });
        await page.reload();
    }
    await page.waitForSelector('.code-chat-messages a', { timeout: 60_000 });
    await page.waitForTimeout(300);
};
// "Navigated" = the main frame is on any document other than the app page (a #hash change stays on it).
const leftTheApp = () => page.url().split('#')[0] !== BASE;

// Click something, report what happened. `act` performs the click.
const trial = async (label, act, { expectOpened, expectNavigation = false, expectPopup = false, expectInvoke = null, fresh = false }) => {
    await load({ fresh });
    await page.evaluate(() => { window.__marker = 'alive'; window.__invokes.length = 0; });
    const popupsBefore = popups;
    const errorsBefore = pageErrors.length;
    await act();
    await page.waitForTimeout(500); // the opener is async (dynamic import of the shell plugin)
    const navigated = leftTheApp();
    // An <a href=""> (or any same-URL navigation) RELOADS the app without changing its URL: the marker is gone.
    const reloaded = !navigated && !(await page.evaluate(() => window.__marker === 'alive').catch(() => false));
    const opened = await page.evaluate(() => window.__opened.slice()).catch(() => []);
    const invokes = await page.evaluate(() => window.__invokes.map((i) => `${i.cmd} ${i.args}`)).catch(() => []);
    const popup = popups - popupsBefore;
    const expectedList = expectOpened === null ? [] : [expectOpened];
    const sameOpened = opened.length === expectedList.length && opened.every((u, i) => {
        try { return new URL(u).href === new URL(expectedList[i]).href; } catch { return u === expectedList[i]; }
    });
    const invoked = expectInvoke === null || invokes.some((line) => expectInvoke.test(line));
    if (expectInvoke !== null) {
        // Opening a file mounts the code editor, whose loader fetches Monaco from a CDN this harness blocks (a rejected
        // script-load Event) — an environment artifact, not an app error. Anything else is kept.
        pageErrors.push(...pageErrors.splice(errorsBefore).filter((message) => message !== 'Event'));
    }
    const detail = `${navigated ? `NAVIGATED to ${page.url()}` : reloaded ? 'RELOADED THE APP (page marker lost)' : 'did not navigate'}${popup ? `, opened ${popup} popup(s)` : ''}; shell open: ${JSON.stringify(opened)}${expectInvoke ? `; ${invoked ? 'invoked ' + expectInvoke : 'DID NOT invoke ' + expectInvoke}` : ''}`;
    check(navigated === expectNavigation && !reloaded && (popup > 0) === expectPopup && sameOpened && invoked, `${label} — ${detail}`);
    if (navigated) await page.goto(BASE); // recover so the next trial starts clean
};

const linkIn = (needle) => page.locator('.code-chat-messages a', { hasText: needle }).first();
const linkByHref = (sel) => page.locator(`.code-chat-messages a${sel}`).first();

console.log('\n[code] markdown links in an assistant message');
await trial('[explicit](https://example.com/explicit)', () => linkByHref('[href="https://example.com/explicit"]').click(), { expectOpened: 'https://example.com/explicit' });
await trial('bare https://example.com/bare', () => linkByHref('[href="https://example.com/bare"]').click(), { expectOpened: 'https://example.com/bare' });
await trial('<https://example.com/angle>', () => linkByHref('[href="https://example.com/angle"]').click(), { expectOpened: 'https://example.com/angle' });
await trial('www.example.com/www (GFM autolink)', () => linkByHref('[href*="example.com/www"]').click(), { expectOpened: 'http://www.example.com/www' });
await trial('[localhost](http://localhost:3000/dev)', () => linkByHref('[href="http://localhost:3000/dev"]').click(), { expectOpened: 'http://localhost:3000/dev' });
await trial('[mail](mailto:hi@example.com)', () => linkByHref('[href^="mailto:"]').click(), { expectOpened: 'mailto:hi@example.com' });
await trial('[noscheme](example.com/noscheme) — a scheme-less host/path', () => linkIn('noscheme').click(), { expectOpened: 'https://example.com/noscheme' });
await trial('[upper](HTTPS://example.com/upper)', () => linkIn('upper').click(), { expectOpened: 'https://example.com/upper' });
await trial('[query](https://example.com/a%20b?x=1&y=2#frag)', () => linkIn('query').click(), { expectOpened: 'https://example.com/a%20b?x=1&y=2#frag' });
const PRIMARY = process.platform === 'darwin' ? 'Meta' : 'Control'; // Ctrl+click is a right-click on macOS: no click event
await trial(`a ${PRIMARY}-click (open in new tab) on a markdown link`, () => linkByHref('[href="https://example.com/explicit"]').click({ modifiers: [PRIMARY] }), { expectOpened: 'https://example.com/explicit' });
await trial('a Shift-click on a markdown link', () => linkByHref('[href="https://example.com/explicit"]').click({ modifiers: ['Shift'] }), { expectOpened: 'https://example.com/explicit' });
await trial('a middle-click on a markdown link', () => linkByHref('[href="https://example.com/explicit"]').click({ button: 'middle' }), { expectOpened: 'https://example.com/explicit' });

console.log('\n[code] links that are NOT external stay in the app');
await trial('[hash](#section) scrolls in place', () => linkIn('hash').click(), { expectOpened: null });
await trial("a tool line's file path opens IN THE EDITOR — it used to be <a href=\"\"> and reload the app", () => page.locator('.code-chat-messages a', { hasText: 'src/a.ts' }).first().click(), { expectOpened: null, expectInvoke: /read_file(_in_project)? .*src\/a\.ts/, fresh: true });
await trial('[file](chatoss-file:///src/b.ts) opens in the editor, not the browser', () => linkIn('file').click(), { expectOpened: null, expectInvoke: /read_file(_in_project)? .*src\/b\.ts/, fresh: true });
await trial('[bundle](ChatOSS.app/Contents/Info.plist) is a path, not a website: nothing opens, nothing navigates', () => linkIn('bundle').click(), { expectOpened: null, fresh: true });
await trial('[bare](example.com) — a bare host on .com/.net/.io/.dev is a website', () => page.locator('.code-chat-messages a', { hasText: /^bare$/ }).first().click(), { expectOpened: 'https://example.com/' });

// Anchors no component owns: what a new renderer, raw-HTML card or widget would leave in the DOM.
const inject = (html) => page.evaluate((markup) => {
    document.querySelectorAll('#e2e-raw').forEach((n) => n.remove());
    const box = document.createElement('div');
    box.id = 'e2e-raw';
    box.style.cssText = 'position:fixed;top:60px;left:320px;z-index:2147483647;background:#fff;padding:8px;border:1px solid #888;';
    box.innerHTML = markup;
    document.body.appendChild(box);
}, html);
console.log('\n[code] raw anchors that no component handles (the page-level guard)');
await trial('<a href="https://example.com/raw">', async () => { await inject('<a id="x" href="https://example.com/raw">raw</a>'); await page.locator('#x').click(); }, { expectOpened: 'https://example.com/raw' });
await trial('<a target="_blank"> — opened ONCE (tauri-plugin-shell\'s own injected listener must not open it a second time)', async () => { await inject('<a id="x" href="https://example.com/blank" target="_blank" rel="noopener">blank</a>'); await page.locator('#x').click(); }, { expectOpened: 'https://example.com/blank' });
await trial('<a target="_blank"> with a mailto: href — once as well', async () => { await inject('<a id="x" href="mailto:blank@example.com" target="_blank">m</a>'); await page.locator('#x').click(); }, { expectOpened: 'mailto:blank@example.com' });
await trial('<a download href="https://…"> to ANOTHER site is not a download (browsers ignore it cross-origin: it navigates) — opened in the browser', async () => { await inject('<a id="x" download="f.zip" href="https://example.com/f.zip">dl</a>'); await page.locator('#x').click(); }, { expectOpened: 'https://example.com/f.zip' });
await trial('a click on a CHILD of an anchor', async () => { await inject('<a href="https://example.com/nested"><span><b id="x">child</b></span></a>'); await page.locator('#x').click(); }, { expectOpened: 'https://example.com/nested' });
await trial('<a href="mailto:…">', async () => { await inject('<a id="x" href="mailto:raw@example.com">m</a>'); await page.locator('#x').click(); }, { expectOpened: 'mailto:raw@example.com' });
await trial('<a href="example.com/x"> (scheme-less)', async () => { await inject('<a id="x" href="example.com/raw-noscheme">n</a>'); await page.locator('#x').click(); }, { expectOpened: 'https://example.com/raw-noscheme' });
await trial('a raw anchor whose parent STOPS click propagation (React-style)', async () => {
    await inject('<div id="p"><a id="x" href="https://example.com/stopped">s</a></div>');
    await page.evaluate(() => document.getElementById('p').addEventListener('click', (e) => e.stopPropagation()));
    await page.locator('#x').click();
}, { expectOpened: 'https://example.com/stopped' });
await trial('<a href="#hash"> is left alone', async () => { await inject('<a id="x" href="#raw-hash">h</a>'); await page.locator('#x').click(); }, { expectOpened: null });
await trial('<a download href="blob:…"> is left alone (a download, not a navigation)', async () => {
    await inject('<a id="x" download="x.txt" href="data:text/plain,hello">d</a>');
    await page.locator('#x').click();
}, { expectOpened: null });

console.log('\n[code] window.open');
await trial("window.open('https://example.com/wo', '_blank')", () => page.evaluate(() => { window.open('https://example.com/wo', '_blank'); }), { expectOpened: 'https://example.com/wo' });

// ── the .aip app frame: a REAL sandboxed iframe running the REAL appBridgeProxy.js ───────────────────────
// (The unit test runs the proxy in a vm with a fake DOM; this is the browser's own sandbox, event order and iframe
// naming.) The host here is a bare page that records every bridge message the frame posts to its parent.
console.log('\n[app frame] a sandboxed .aip app frame running the real appBridgeProxy.js');
{
    const frameContext = await browser.newContext();
    await frameContext.route(/^https?:\/\//, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: STUB }));
    const host = await frameContext.newPage();
    const proxySource = readFileSync(join(ROOT, 'src/lib/appBridgeProxy.js'), 'utf8').replace(/<\/script/gi, '<\\/script');
    const appHtml =
        '<!doctype html><meta charset="utf-8"><script>' + proxySource + '</script>' +
        '<a id="ext" href="https://example.com/frame">ext</a> ' +
        '<a id="dl" download="f.zip" href="https://example.com/f.zip">dl</a> ' +
        '<a id="rel" href="sub/page.html">rel</a> ' +
        '<a id="hash" href="#x">hash</a> ' +
        '<a id="named" target="viewer" href="https://example.com/viewer">named</a> ' +
        '<a id="handled" href="https://example.com/handled">handled</a> ' +
        '<a id="stopped-anchor" href="https://example.com/stopped-anchor" onclick="event.stopPropagation()">own onclick stops propagation</a> ' +
        '<div id="card" onclick="event.stopPropagation()"><a id="in-card" href="https://example.com/in-card">link inside a card that stops propagation</a></div> ' +
        '<div id="root"><a id="in-root" href="https://example.com/in-root">link under a root listener (how React 17+ delegates)</a></div> ' +
        '<a id="owned" data-chatoss-link="app" href="https://example.com/owned">the app owns this one</a> ' +
        '<iframe name="viewer" style="width:200px;height:80px"></iframe>' +
        '<script>window.__ownedClicks = 0;' +
        'document.getElementById("handled").addEventListener("click", function (e) { e.preventDefault(); chatoss.openExternal.open("https://example.com/handled"); });' +
        'document.getElementById("root").addEventListener("click", function (e) { e.stopPropagation(); });' +
        'document.getElementById("owned").addEventListener("click", function (e) { e.preventDefault(); window.__ownedClicks++; });</script>';
    await frameContext.route('https://app.test/app.html*', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: appHtml }));
    await host.setContent('<iframe id="f" sandbox="allow-scripts" style="width:700px;height:420px"></iframe>');
    await host.evaluate(() => {
        window.__calls = [];
        window.addEventListener('message', (e) => {
            const d = e.data;
            if (d && d.__chatoss) window.__calls.push({ namespace: d.namespace, method: d.method, args: d.args });
        });
    });
    const loadFrame = async () => {
        await host.evaluate((src) => { window.__calls.length = 0; document.getElementById('f').src = src; }, `https://app.test/app.html?t=${Date.now()}`);
        await host.frameLocator('#f').locator('#ext').waitFor({ timeout: 10_000 });
    };
    const frameOf = async () => (await host.$('#f')).contentFrame();
    const opens = () => host.evaluate(() => window.__calls.filter((c) => c.namespace === 'openExternal' && c.method === 'open').map((c) => c.args[0]));
    const frameCase = async (label, act, expectOpens, expectFrameStaysPut = true) => {
        await loadFrame();
        await act();
        await host.waitForTimeout(400);
        const got = await opens();
        const frame = await frameOf();
        const stayed = (await frame.evaluate(() => !!document.getElementById('ext')).catch(() => false)) === true;
        check(JSON.stringify(got) === JSON.stringify(expectOpens) && (!expectFrameStaysPut || stayed), `${label} — host got ${JSON.stringify(got)}${stayed ? '' : '; THE APP FRAME NAVIGATED AWAY'}`);
    };
    const inFrame = (selector) => host.frameLocator('#f').locator(selector);
    await frameCase('<a href="https://…"> is routed to openExternal.open; the frame stays put', () => inFrame('#ext').click(), ['https://example.com/frame']);
    await frameCase('<a download href="https://…"> to another site too (browsers ignore `download` cross-origin)', () => inFrame('#dl').click(), ['https://example.com/f.zip']);
    await frameCase('a middle-click is routed too', () => inFrame('#ext').click({ button: 'middle' }), ['https://example.com/frame']);
    await frameCase('a relative link is the app\'s own business', () => inFrame('#rel').click(), [], false);
    await frameCase('a #hash link is left alone', () => inFrame('#hash').click(), []);
    await frameCase('a link whose target is the app\'s own <iframe name="viewer"> loads into it', () => inFrame('#named').click(), []);
    {
        const viewer = (await frameOf()).childFrames().find((f) => f.name() === 'viewer');
        check(viewer !== undefined && viewer.url() === 'https://example.com/viewer', `…and the viewer iframe really loaded it (${viewer ? viewer.url() : 'no viewer frame'})`);
    }
    await frameCase('a click the app handles ITSELF (preventDefault + its own openExternal.open) is opened once, not twice', () => inFrame('#handled').click(), ['https://example.com/handled']);
    // The reason the guard is in the CAPTURE phase: a link inside a clickable card is a very common generated-app pattern,
    // and a stopPropagation anywhere on its path hides the click from a bubble-phase guard (the frame then navigates).
    await frameCase('a link whose OWN onclick stops propagation is still routed (the frame does not navigate)', () => inFrame('#stopped-anchor').click(), ['https://example.com/stopped-anchor']);
    await frameCase('a link inside a card that stops propagation is still routed', () => inFrame('#in-card').click(), ['https://example.com/in-card']);
    await frameCase('a link under a root listener that stops propagation (React 17+ style) is still routed', () => inFrame('#in-root').click(), ['https://example.com/in-root']);
    await frameCase('data-chatoss-link="app" hands the link back to the app: nothing is opened, the app\'s handler ran', async () => {
        await inFrame('#owned').click();
        await host.waitForTimeout(100);
        const ran = await (await frameOf()).evaluate(() => window.__ownedClicks);
        check(ran === 1, `…the app's own handler ran exactly once (${ran})`);
    }, []);
    await frameCase("window.open('https://…') inside the frame is routed too", async () => { await (await frameOf()).evaluate(() => { window.open('https://example.com/wo', '_blank'); }); }, ['https://example.com/wo']);
    await frameContext.close();
}

console.log(`\nno page errors: ${pageErrors.length === 0 ? 'yes' : pageErrors.slice(0, 3).join(' | ')}`);
checks += 1;
if (pageErrors.length > 0) failures.push(`page errors: ${pageErrors.slice(0, 2).join(' | ')}`);

await context.close();
await browser.close();
staticServer.close();
await backend.close();
if (failures.length > 0) {
    console.error(`\ne2e-external-links: ${failures.length} of ${checks} checks FAILED:`);
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exit(1);
}
console.log(`\ne2e-external-links: ${checks} checks passed`);
