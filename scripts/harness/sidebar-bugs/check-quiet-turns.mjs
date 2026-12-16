// Dev-server check for the quiet-turns renderer filter: seed a conversation
// containing a hidden wake user message + a quiet ⏳ acknowledgment, and
// assert the transcript renders ONLY the real messages.
//
// Usage: `npm run dev`, then
//   node scripts/harness/sidebar-bugs/check-quiet-turns.mjs [--url=http://localhost:5173/]
// (needs `npm install` and `npx playwright install chromium`; CHROMIUM_BIN pins a browser executable)

import { chromium } from 'playwright';

const url = process.argv.find((a) => a.startsWith('--url='))?.split('=')[1] ?? 'http://localhost:5173/';

const conversation = {
    id: 'quiet-check-1',
    title: 'quiet turns check',
    projectRoot: '/tmp/quiet-check-project',
    lastClickedAt: 1700000000000,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    messagesLoaded: true,
    messages: [
        { id: 'm1', role: 'user', content: 'do the task', timestamp: 1 },
        { id: 'm2', role: 'assistant', content: 'on it', timestamp: 2 },
        // The engine-injected wake — must NOT render as a user bubble.
        { id: 'm3', role: 'user', content: 'Background task finished — npm test\n\nTask id: t1\nStatus: exit code 0', hidden: true, timestamp: 3 },
        // The agent's pure acknowledgment — must NOT render.
        { id: 'm4', role: 'assistant', content: '⏳', timestamp: 4 },
        // A real continuation — MUST render.
        { id: 'm5', role: 'assistant', content: 'final summary: all green', timestamp: 5 },
    ],
};

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN });
const context = await browser.newContext();
await context.addInitScript(({ conversation }) => {
    localStorage.setItem('chatoss.code.chats.v1', JSON.stringify([conversation]));
    localStorage.setItem('chatoss.section.v1', 'code');
}, { conversation });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (err) => errors.push(String(err).slice(0, 200)));
await page.goto(url, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.code-sidebar .conversation-row', { timeout: 30000 });
// Open the seeded conversation.
await page.locator('.code-sidebar .conversation-row', { hasText: 'quiet turns check' }).first().click();
await page.waitForSelector('.code-chat-pane .msg', { timeout: 30000 });
await page.waitForTimeout(500);

const state = await page.evaluate(() => {
    const pane = document.querySelector('.code-chat-pane');
    const userBubbles = [...(pane?.querySelectorAll('.msg.user') ?? [])].map((el) => el.textContent ?? '');
    const bodies = [...(pane?.querySelectorAll('.msg-body') ?? [])].map((el) => el.textContent ?? '');
    const all = pane?.textContent ?? '';
    return { userBubbles, bodies, all };
});

let failed = false;
const check = (cond, label) => {
    console.log(`  ${cond ? '✓' : '✗'} ${label}`);
    if (!cond) failed = true;
};

console.log('quiet-turns renderer check:');
check(state.userBubbles.length === 1, `exactly one user bubble renders (got ${state.userBubbles.length})`);
check(!state.all.includes('Background task finished'), 'the hidden wake text is not in the transcript');
check(!state.all.includes('⏳'), 'the quiet ack is not in the transcript');
check(state.all.includes('final summary: all green'), 'the real continuation renders');
check(state.all.includes('on it'), 'the earlier real assistant message renders');
check(errors.length === 0, 'no page errors');

await browser.close();
if (failed) {
    console.error('FAIL — quiet-turns renderer check failed.');
    process.exit(1);
}
console.log('PASS — hidden wakes and quiet acks do not render; real messages do.');
