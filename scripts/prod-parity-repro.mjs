// scripts/prod-parity-repro.mjs — the production-parity harness (postmortem
// card 3 + card 4's built-bundle smoke).
//
// WHY THIS EXISTS: the opencode-terminal-freeze hunt (docs/opencode-terminal-
// freeze-postmortem.md) burned two days because every harness ran against
// UNMINIFIED code — 121 test files run source TS via tsx, and the browser
// repro imported bare specifiers through the Vite dev server. The esbuild
// dead-store defect existed only in the production bundle, so it was
// structurally invisible until a probe was baked into a production build on
// day two. This harness makes that impossible to repeat: it builds the REAL
// bundle, serves it via `vite preview`, and replays every committed CLI
// boot-stream fixture through the SAME minified, ES-lowered xterm chunks the
// app's terminals run — in a headless browser, with window.onerror armed
// FIRST (prod-parity.html does that in its inline <head> script; that
// one-line listener is what solved the hunt).
//
// Per fixture it asserts:
//   1. ROWS PAINTED — the DOM terminal painted real content at some point in
//      the stream (a wedged write queue paints nothing).
//   2. MODE-QUERY REPLIES — when the stream carries DECRQM queries
//      (`CSI ? Ps $ p`), the renderer emitted the matching mode reports
//      (`CSI ? Ps ; Pm $ y`) on BOTH the DOM and headless chunks. The hunt's
//      defect threw ReferenceError on entry to the DECRQM handler, so zero
//      replies is the exact signature of the bug.
//   3. ZERO WINDOW ERRORS — the page's own window.onerror/unhandledrejection
//      capture (armed before any module code) plus Playwright's pageerror
//      channel must both stay empty.
//
// It also prints the BUILD FINGERPRINT the page reports (app version, build
// target, Vite version — baked in via `define` in vite.config.ts) and fails
// if the page is not a Vite build — so the harness can never silently run
// against the dev server.
//
// Usage:
//   node scripts/prod-parity-repro.mjs              # build + preview + replay
//   node scripts/prod-parity-repro.mjs --no-build   # assume dist/ exists
//   node scripts/prod-parity-repro.mjs --port 4173  # pin the preview port
//
// Requirements: `npm install` (playwright devDependency) and a Chromium
// download (`npx playwright install chromium`; CI adds --with-deps on Linux).
// Plain Node otherwise — no shell, no POSIX-only paths (AGENTS.md golden
// rule #9); npm/vite are spawned with shell:true so Windows resolves
// npm.cmd / vite.cmd via PATHEXT.

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const ENTRY = 'prod-parity.html';
const FIXTURES_DIR = join(ROOT, 'fixtures', 'cli-boot-streams');

const args = process.argv.slice(2);
const noBuild = args.includes('--no-build');
const portArg = args.find((a) => a.startsWith('--port='));
const fixturesArg = args.find((a) => a.startsWith('--fixtures='));
const fixturesDir = fixturesArg ? join(ROOT, fixturesArg.split('=')[1]) : FIXTURES_DIR;

const fail = (msg) => {
    console.error(`prod-parity: FAIL — ${msg}`);
    process.exit(1);
};

const run = (cmd, cmdArgs, opts = {}) =>
    new Promise((resolve) => {
        const child = spawn(cmd, cmdArgs, { cwd: ROOT, shell: true, stdio: 'inherit', ...opts });
        child.on('close', (code) => resolve(code ?? 1));
        child.on('error', (err) => {
            console.error(`prod-parity: cannot run ${cmd}: ${err.message}`);
            resolve(1);
        });
    });

const freePort = () =>
    new Promise((resolve, reject) => {
        const srv = createServer();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
    });

const waitForServer = async (url, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(url);
            if (res.ok) return;
        } catch {
            /* not up yet */
        }
        await new Promise((r) => setTimeout(r, 250));
    }
    if (previewLog.trim()) console.error(`prod-parity: vite preview output:\n${previewLog.trim()}`);
    fail(`preview server never answered at ${url}`);
};

// ── 1. Build (unless --no-build) ────────────────────────────────────────────
if (!noBuild) {
    console.log('prod-parity: building the production bundle (npm run build — tsc && vite build && check-bundle)…');
    const code = await run('npm', ['run', 'build']);
    if (code !== 0) fail('npm run build failed — fix the build before running the harness');
} else {
    console.log('prod-parity: --no-build — assuming dist/ is current');
}
if (!existsSync(join(DIST, ENTRY))) {
    fail(`${ENTRY} missing from dist/ — the prod-parity entry is not part of the build (check rollupOptions.input in vite.config.ts)`);
}

// ── 2. Serve the built bundle via `vite preview` ───────────────────────────
const port = portArg ? Number(portArg.split('=')[1]) : await freePort();
console.log(`prod-parity: starting vite preview on 127.0.0.1:${port} (serving dist/)…`);
// Spawn vite's JS entry through THIS node — no shell, no PATHEXT, no
// `.bin` shim. The obvious alternative, `node_modules/.bin/vite` with
// shell:true, breaks on Windows (windows-check.yml runs this harness there):
// cmd.exe reads a forward slash in the command position as a switch, so
// `node_modules/.bin/vite` becomes "'node_modules' is not recognized…"
// (AGENTS.md golden rule #9).
const VITE_BIN = join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
if (!existsSync(VITE_BIN)) fail(`${VITE_BIN} missing — run \`npm install\` first`);
const preview = spawn(process.execPath, [VITE_BIN, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
});
let previewLog = '';
preview.stdout.on('data', (d) => (previewLog += d));
preview.stderr.on('data', (d) => (previewLog += d));
const stopPreview = () => {
    try {
        preview.kill();
    } catch {
        /* already gone */
    }
};
process.on('exit', stopPreview);
process.on('SIGINT', () => {
    stopPreview();
    process.exit(130);
});

const pageUrl = `http://127.0.0.1:${port}/${ENTRY}`;
await waitForServer(pageUrl, 20000);

// The served page must be the BUILT bundle: its HTML references hashed
// ./assets/ chunks, never /src/ modules (the dev server's signature). The
// fingerprint check below is not enough on its own — `define` applies in dev
// too, so a dev page would also report source 'vite'.
{
    const html = await (await fetch(pageUrl)).text();
    if (html.includes('/src/')) {
        stopPreview();
        fail('the served page references /src/ modules — that is the DEV server, not the built bundle');
    }
    if (!html.includes('assets/')) {
        stopPreview();
        fail('the served page references no assets/ chunks — it is not the built bundle');
    }
}

// ── 3. Headless browser (playwright) ───────────────────────────────────────
let chromium;
try {
    ({ chromium } = await import('playwright'));
} catch {
    stopPreview();
    fail('playwright is not installed — run `npm install` then `npx playwright install chromium` (Linux CI: --with-deps)');
}
let browser;
try {
    browser = await chromium.launch({ headless: true });
} catch (err) {
    stopPreview();
    fail(`cannot launch Chromium (${err.message.split('\n')[0]}) — run \`npx playwright install chromium\` (Linux CI: --with-deps)`);
}

const page = await browser.newPage();
const pageErrors = [];
page.on('pageerror', (err) => pageErrors.push(String(err.message || err)));

try {
    await page.goto(pageUrl, { waitUntil: 'load' });
    try {
        await page.waitForFunction(() => window.__PROD_PARITY_READY__ === true, null, { timeout: 15000 });
    } catch {
        const loadErrors = await page.evaluate(() => window.__PROD_PARITY_ERRORS__.slice()).catch(() => []);
        fail(
            `the prod-parity entry never became ready — the built chunk failed to load or threw at module scope: ${[
                ...loadErrors.map((e) => e.message),
                ...pageErrors,
            ].join(' | ') || 'no error captured'}`,
        );
    }

    // The page must be a Vite build (define globals present) — never the dev
    // server, whose unminified ESM cannot see the bug class this harness
    // exists to catch.
    const fingerprint = await page.evaluate(() => window.__PROD_PARITY_FINGERPRINT__);
    console.log(
        `prod-parity: page fingerprint — ChatOSS ${fingerprint.appVersion} · build target ${fingerprint.buildTarget} · Vite ${fingerprint.viteVersion} (source: ${fingerprint.source})`,
    );
    if (fingerprint.source !== 'vite') {
        fail('the page is not a Vite build (fingerprint source is not "vite") — the harness must run against the built bundle');
    }

    // The entry chunk itself must have executed cleanly.
    const loadErrors = await page.evaluate(() => window.__PROD_PARITY_ERRORS__.slice());
    if (loadErrors.length > 0 || pageErrors.length > 0) {
        fail(`the prod-parity entry threw during load: ${[...loadErrors.map((e) => e.message), ...pageErrors].join(' | ')}`);
    }

    // ── 4. Replay every committed fixture through the built bundle ─────────
    const files = readdirSync(fixturesDir)
        .filter((name) => name.endsWith('.json'))
        .sort();
    if (files.length === 0) fail(`no fixtures in ${fixturesDir} — run scripts/capture-cli-boot.py first`);

    const results = [];
    for (const name of files) {
        const fixture = JSON.parse(readFileSync(join(fixturesDir, name), 'utf8'));
        pageErrors.length = 0;
        let result;
        try {
            result = await page.evaluate((f) => window.__runProdParityFixture(f), fixture);
        } catch (err) {
            // A wedged write rejects the bounded await inside the page — that
            // IS the failure signal, reported per fixture, not a harness crash.
            results.push({
                label: `${fixture.cli}-${fixture.variant}`,
                ok: false,
                problems: [`replay threw: ${err instanceof Error ? err.message : String(err)}`],
                result: null,
            });
            console.log(`  FAIL ${fixture.cli}-${fixture.variant} — replay threw: ${err instanceof Error ? err.message : String(err)}`);
            continue;
        }
        const label = `${result.cli}-${result.variant}`;
        const problems = [];
        if (result.painted === 0) problems.push('no rows painted (the write queue is wedged or the renderer never painted)');
        if (result.decrqmQueries > 0 && (result.domReplies === 0 || result.headlessReplies === 0)) {
            problems.push(
                `${result.decrqmQueries} DECRQM queries in the stream but replies: dom=${result.domReplies} headless=${result.headlessReplies} — the mode-query handler is broken (the hunt's exact signature)`,
            );
        }
        if (result.windowErrors.length > 0) {
            problems.push(`window errors: ${result.windowErrors.map((e) => `${e.message} @ ${e.source}:${e.lineno}`).join(' | ')}`);
        }
        if (pageErrors.length > 0) problems.push(`page errors: ${pageErrors.join(' | ')}`);
        results.push({ label, ok: problems.length === 0, problems, result });
        console.log(
            `  ${problems.length === 0 ? 'ok  ' : 'FAIL'} ${label} — painted=${result.painted} rows, decrqm=${result.decrqmQueries}, replies dom=${result.domReplies} headless=${result.headlessReplies}, windowErrors=${result.windowErrors.length}`,
        );
        for (const p of problems) console.log(`       ${p}`);
    }

    const failed = results.filter((r) => !r.ok);
    console.log(`\nprod-parity: ${results.length - failed.length}/${results.length} fixtures passed against the built bundle.`);
    if (failed.length > 0) {
        console.error(`prod-parity: FAIL — ${failed.length} fixture(s) failed: ${failed.map((f) => f.label).join(', ')}`);
        process.exitCode = 1;
    }

    // ── 5. 🔴 The REAL APP must render (the v1.27.0 lesson) ─────────────────
    // Everything above drives the terminal chunks through a HARNESS page, and
    // the packaged `--self-test` renders SelfTestApp — so nothing in the release
    // pipeline ever mounted the app itself. v1.27.0 shipped a render loop at
    // the app root (a useSyncExternalStore getSnapshot that returned a new
    // array on every call → React error #185) which replaced the whole UI with
    // the crash screen for every user on every start, and could not even
    // update itself. Load the app's own index.html from the same built bundle
    // and fail if the root error boundary is what it rendered. Only the two
    // definitive signals fail the gate — the crash screen, or nothing mounted
    // at all; the browser has no Tauri bridge, so other page errors are
    // reported, not judged.
    {
        const appPage = await browser.newPage();
        const appErrors = [];
        appPage.on('pageerror', (err) => appErrors.push(String(err.message || err)));
        await appPage.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'load' });
        const mounted = await appPage
            .waitForFunction(() => (document.getElementById('root')?.childElementCount ?? 0) > 0, null, { timeout: 15000 })
            .then(() => true)
            .catch(() => false);
        // A render loop fails within milliseconds of mounting; this settle just
        // makes sure every root-level store and effect has had its turn.
        await appPage.waitForTimeout(2000);
        const crashScreen = await appPage.evaluate(() => {
            const text = document.body?.innerText ?? '';
            if (!text.includes('ChatOSS hit a rendering error')) return null;
            return document.querySelector('pre')?.textContent?.slice(0, 400) ?? '(no details)';
        });
        if (appErrors.length) console.log(`prod-parity: app page errors (browser-only, not judged): ${appErrors.slice(0, 5).join(' | ')}`);
        if (crashScreen !== null) {
            console.error(`prod-parity: FAIL — the REAL APP rendered its crash screen: ${crashScreen}`);
            process.exitCode = 1;
        } else if (!mounted) {
            console.error('prod-parity: FAIL — the real app mounted nothing into #root within 15s');
            process.exitCode = 1;
        } else {
            console.log('prod-parity: the real app rendered without hitting the crash screen.');
        }
        await appPage.close().catch(() => {});
    }
} finally {
    await browser.close().catch(() => {});
    stopPreview();
}
