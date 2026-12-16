// Symptom 1 repro — the REAL app in the Vite dev server, seeded with the
// user's REAL code_chats metadata (593 rows from the live SQLite DB), the
// sort menu set to "Alphabetical". Asserts the three screenshot conversations
// render in alphabetical order inside the chat-oss project group.
//
// Usage: `npm run dev`, then
//   node scripts/harness/sidebar-bugs/repro-sort.mjs [--url=http://localhost:5173/]
// Needs a dataset that is NOT committed (it is the owner's real chat metadata): by default
// tmp/scratch/sidebar-bugs/code_chats_meta.jsonl, or CODE_CHATS_META=<path>. One JSON object per
// line — the rows are stored verbatim as the app's localStorage `chatoss.code.chats.v1`.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const url = process.argv.find((a) => a.startsWith('--url='))?.split('=')[1] ?? 'http://localhost:5173/';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DATA = process.env.CODE_CHATS_META ?? join(ROOT, 'tmp/scratch/sidebar-bugs/code_chats_meta.jsonl');
if (!existsSync(DATA)) {
    console.error(
        `repro-sort: no dataset at ${DATA} — it is the owner's real chat metadata and is not committed. ` +
            "Set CODE_CHATS_META=<path to a JSONL of code chats>.",
    );
    process.exit(2);
}
const rows = readFileSync(DATA, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

const TARGETS = [
    'in Launch mode, while in 4 square view mode, ...',
    'do the in progress task. don’t make any code ...',
    'Launch Mode — Handoff Brief What Launch mode ...',
];

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN });
const context = await browser.newContext();
await context.addInitScript(
    ({ chats, targets }) => {
        localStorage.setItem('chatoss.code.chats.v1', JSON.stringify(chats));
        localStorage.setItem('chatoss.code.projectSort.v1', 'alpha');
        localStorage.setItem('chatoss.section.v1', 'code');
        window.__targets = targets;
    },
    { chats: rows, targets: TARGETS },
);

const page = await context.newPage();
const errors = [];
page.on('pageerror', (err) => errors.push(String(err)));
await page.goto(url, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.code-sidebar .conversation-row', { timeout: 30000 });

// Find the chat-oss project group and expand it if collapsed.
const group = page.locator('.code-project-group', { has: page.locator('.code-project-name-text', { hasText: 'chat-oss' }) }).first();
await group.waitFor({ timeout: 10000 });
const toggle = group.locator('.code-project-toggle');
if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();

// Exercise the "Show more" path (the group has 158 chats; initial batch is 7).
// Under alpha the three targets sit deep in the A→Z order, so reveal batches
// until all three are visible (or the button is exhausted).
for (let i = 0; i < 12; i += 1) {
    const more = group.locator('.code-show-btn', { hasText: 'Show more' });
    if ((await more.count()) === 0) break;
    await more.first().click();
    const titles = await group.locator('.conversation-row .conversation-title').allTextContents();
    if (TARGETS.every((t) => titles.includes(t))) break;
}

// Read the rendered order of the three screenshot conversations (DOM order).
const order = await group.locator('.conversation-row .conversation-title').allTextContents();
const positions = TARGETS.map((t) => order.findIndex((title) => title === t));
const rendered = TARGETS
    .map((t, i) => ({ title: t, pos: positions[i] }))
    .filter((entry) => entry.pos >= 0)
    .sort((a, b) => a.pos - b.pos)
    .map((entry) => entry.title);

await browser.close();

if (errors.length > 0) {
    console.error('PAGE ERRORS:', errors);
    process.exit(1);
}
if (rendered.some((t) => t === null)) {
    console.error('FAIL — not all three screenshot conversations rendered:', rendered);
    process.exit(1);
}
const alpha = [...rendered].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
if (JSON.stringify(rendered) !== JSON.stringify(alpha)) {
    console.error('FAIL — Alphabetical sort not applied to conversations:');
    console.error('  rendered:', rendered);
    console.error('  expected:', alpha);
    process.exit(1);
}
console.log('PASS — the three screenshot conversations render alphabetically:', rendered);
