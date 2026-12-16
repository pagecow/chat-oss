// Variant 3 (the documented race): a background command finishes at the same moment
// the user clicks the queued chip's up arrow. The wake turn and the redirect turn both
// want the conversation — this checks whether the interrupting user message survives.
//
// Run (three terminals, repo root; needs `npm install` and `npx playwright install chromium`):
//   node scripts/harness/fake-ollama.mjs      # fake model server on :11999, logs every /api/chat body
//   npm run dev                               # the real app on :5173
//   node scripts/harness/repro-queue-interrupt-wake.mjs
// Env: APP_URL (default http://localhost:5173/), FAKE_OLLAMA_PORT (default 11999), FAKE_OLLAMA_LOG
//      (must match the fake server; default tmp/scratch/fake-ollama-requests.jsonl, throwaway).

import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const APP = process.env.APP_URL ?? 'http://localhost:5173/';
const HOST = `http://localhost:${process.env.FAKE_OLLAMA_PORT || 11999}`;
const REQUEST_LOG = process.env.FAKE_OLLAMA_LOG ?? join(ROOT, 'tmp/scratch/fake-ollama-requests.jsonl');
const SHOT = join(ROOT, 'tmp/scratch/repro-queue-interrupt-wake.png');
mkdirSync(dirname(SHOT), { recursive: true });
const failures = [];
const ok = (name, cond, extra = '') => {
    console.log(`${cond ? 'ok  ' : 'FAIL'} - ${name}${extra ? ` (${extra})` : ''}`);
    if (!cond) failures.push(name);
};

const browser = await chromium.launch();
const page = await browser.newPage();
const logs = [];
page.on('console', (msg) => {
    const text = msg.text();
    if (/chatoss|lostpatch|lostwrite|runTurn|queued|redirect|wake/i.test(text)) logs.push(`${msg.type()}: ${text.slice(0, 400)}`);
});
page.on('pageerror', (err) => logs.push(`pageerror: ${String(err).slice(0, 200)}`));

await page.addInitScript(
    ([host]) => {
        const settings = JSON.parse(localStorage.getItem('chatoss.settings.v1') || '{}');
        localStorage.setItem('chatoss.settings.v1', JSON.stringify({ ...settings, ollamaHost: host, defaultCodeMode: 'auto', defaultReasoning: true }));
        localStorage.setItem('chatoss.model.v1', 'fake-agent:latest');

        const handlers = new Map();
        window.__chatossEmit = (event, payload) => {
            for (const handler of handlers.get(event) ?? []) handler({ event, id: 0, payload });
        };
        let taskSeq = 0;
        const invoke = async (cmd, args) => {
            if (cmd === 'plugin:event|listen') {
                const name = args?.event;
                const list = handlers.get(name) ?? [];
                if (args?.handler != null && window[`_${args.handler}`]) list.push(window[`_${args.handler}`]);
                handlers.set(name, list);
                return 1;
            }
            if (cmd === 'plugin:event|unlisten') return null;
            if (cmd === 'agent_exec_background') return `bg-task-${++taskSeq}`;
            if (cmd === 'agent_exec_background_status')
                return { taskId: 'bg-task-1', command: 'sleep 999', status: 'running', output: '', exitCode: null, startedAtMs: Date.now(), stalled: false, lastOutputAtMs: Date.now() };
            if (cmd === 'agent_exec') return { output: 'fake', exitCode: 0, timedOut: false, cancelled: false };
            if (cmd === 'agent_kill') return null;
            if (cmd.startsWith('db_')) {
                if (cmd === 'db_list' || cmd === 'db_get_all' || cmd === 'db_search') return [];
                if (cmd === 'db_claim_flag') return true;
                if (cmd === 'db_last_backup') return 0;
                return null;
            }
            if (cmd === 'read_project_memory' || cmd === 'read_memory') return null;
            if (cmd === 'list_directory' || cmd === 'read_project_folder') return { root: '', entries: [] };
            if (cmd === 'git_list_branches') return { current: 'main', branches: ['main'] };
            if (cmd.startsWith('pty_')) return cmd === 'pty_spawn' ? 'fake-pty' : null;
            if (cmd.startsWith('terminal_')) return cmd === 'terminal_list' ? [] : null;
            return null;
        };
        window.__TAURI_INTERNALS__ = {
            invoke,
            transformCallback: (cb) => {
                const id = Math.floor(Math.random() * 1e9);
                window[`_${id}`] = cb;
                return id;
            },
            unregisterCallback: () => {},
            convertFileSrc: (p) => p,
            metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
        };
        // @tauri-apps/api's unlisten() calls this; without the stub every unlisten throws a pageerror
        // (the same stub scripts/e2e-*.mjs use).
        window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    },
    [HOST],
);

await page.goto(APP, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(3000);
const composer = page.locator('textarea.composer-input').first();
await composer.waitFor({ timeout: 20000 });
await composer.click();
await composer.fill('SLOWBG start a background command');
await composer.press('Enter');
await page.waitForTimeout(900);
await composer.click();
await composer.fill('BREAKING QUESTION: answer me now');
await composer.press('Enter');
await page.waitForTimeout(2500);
ok('message is queued', (await page.locator('.code-queued-item').count()) > 0);

// The command finishes AND the user clicks the up arrow in the same tick — the wake
// the completion owes and the redirect both want this conversation.
await page.evaluate(() => {
    const button = document.querySelector('.code-queued-send');
    button?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    window.__chatossEmit('agent-exec-background://done', {
        taskId: 'bg-task-1',
        command: 'sleep 999',
        status: 'completed',
        output: 'build ok',
        exitCode: 0,
        startedAtMs: Date.now() - 5000,
        stalled: false,
        lastOutputAtMs: Date.now(),
    });
});
await page.waitForTimeout(7000);

const allText = await page.evaluate(() => document.body.innerText);
ok('queued text appears in the transcript after the interrupt', /BREAKING QUESTION/.test(allText));

const messages = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.msg')).map((n) => ({
        role: n.className.includes('user') ? 'user' : 'assistant',
        text: (n.innerText || '').replace(/\s+/g, ' ').slice(0, 120),
    })),
);
console.log('--- transcript ---');
for (const m of messages) console.log(`  ${m.role}: ${m.text}`);

const requests = readFileSync(REQUEST_LOG, 'utf8').trim().split('\n').filter(Boolean);
const parsed = requests.map((line) => JSON.parse(line));
console.log('--- requests ---');
for (const [i, req] of parsed.entries()) {
    const tail = (req.messages ?? []).slice(-3).map((m) => `${m.role}:${(typeof m.content === 'string' ? m.content : '').replace(/\s+/g, ' ').slice(0, 45)}`);
    console.log(`  #${i} (${req.messages?.length}): ${JSON.stringify(tail)}`);
}
const lastUser = [...(parsed[parsed.length - 1]?.messages ?? [])].reverse().find((m) => m.role === 'user');
ok(
    'the interrupting message stays in the model\u2019s context afterwards',
    parsed.some((req) => (req.messages ?? []).some((m) => m.role === 'user' && /BREAKING QUESTION/.test(typeof m.content === 'string' ? m.content : ''))),
    (typeof lastUser?.content === 'string' ? lastUser.content : '').slice(0, 80),
);
ok('the interrupting message survived every later write', /BREAKING QUESTION/.test(await page.evaluate(() => document.body.innerText)));

// The claim must be RELEASED: a plain follow-up send still runs (a leaked
// drainInFlightRef would queue it forever behind a start that never was).
await page.waitForTimeout(1000);
await page.evaluate(() => window.__chatossEmit('agent-exec-background://done', { taskId: 'bg-task-1', command: 'sleep 999', status: 'completed', output: 'again', exitCode: 0, startedAtMs: 1, stalled: false, lastOutputAtMs: Date.now() }));
await page.waitForTimeout(1500);
await composer.click();
await composer.fill('AFTERMATH plain follow-up');
await composer.press('Enter');
await page.waitForTimeout(4000);
const afterText = await page.evaluate(() => document.body.innerText);
ok('a later plain send still runs (no leaked claim)', /AFTERMATH plain follow-up/.test(afterText));
await page.screenshot({ path: SHOT, fullPage: true });
if (logs.length) console.log('--- console ---\n' + logs.slice(-20).join('\n'));
console.log(`\n${failures.length === 0 ? 'PASS' : `FAIL (${failures.length})`}: ${failures.join(' | ')}`);
await browser.close();
if (failures.length > 0) process.exitCode = 1; // a red run must not exit 0
