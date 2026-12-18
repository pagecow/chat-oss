// Built-bundle smoke test for the dedicated parallel PR Review workspace.
// Usage: npm run build && node scripts/e2e-pr-review-workspace.mjs [--shots=/some/dir]
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';

const ROOT = process.cwd();
const DIST = join(ROOT, 'dist');
const shotsArg = process.argv.find((arg) => arg.startsWith('--shots='));
const SHOTS = shotsArg?.slice('--shots='.length) ?? null;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
if (!existsSync(join(DIST, 'index.html'))) throw new Error('Run npm run build first.');

const { chromium } = await import('playwright');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.map': 'application/json' };
const server = http.createServer((req, res) => {
    let path = decodeURIComponent((req.url ?? '/').split('?')[0]);
    if (path === '/') path = '/index.html';
    const file = join(DIST, path);
    if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) {
        res.writeHead(404);
        res.end();
        return;
    }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(String(error.message).slice(0, 240)));
let checks = 0;
const ok = (condition, message) => {
    assert.ok(condition, message);
    checks += 1;
    console.log(`  ✓ ${message}`);
};
const eq = (actual, expected, message) => {
    assert.deepEqual(actual, expected, message);
    checks += 1;
    console.log(`  ✓ ${message}`);
};

try {
    await page.goto(url);
    await page.waitForTimeout(2200);
    await page.locator('.mode-pill').first().click();
    await page.getByRole('menuitemradio', { name: /PR Review/ }).click();
    await page.getByRole('heading', { name: 'Review a pull request', exact: true }).waitFor();
    ok(true, 'PR Review replaces the generic Code Agent welcome');
    eq(await page.getByRole('heading', { name: 'Code Agent', exact: true }).count(), 0, 'the old welcome is gone');
    const urlInput = page.getByRole('textbox', { name: 'Pull request URL' });
    ok(await urlInput.isVisible(), 'the dedicated PR URL input is visible');
    ok(await page.locator('.code-chat-composer textarea').isVisible(), 'the bottom composer remains visible on the setup screen');

    await urlInput.fill('not a pull request');
    await page.getByRole('button', { name: /^Start PR Review/ }).click();
    await page.getByRole('alert').waitFor();
    ok((await page.getByRole('alert').innerText()).includes('could not read'), 'an invalid PR URL is rejected before any run starts');

    await urlInput.fill('https://github.com/o/r/pull/1');
    await page.getByRole('button', { name: '+ Add model', exact: true }).click();
    eq(await page.locator('.code-prreview-model-row').count(), 2, 'a second reviewer can be added');
    const second = page.locator('.code-prreview-model-row').nth(1);
    await second.locator('.model-selector').getByRole('button').first().click();
    const picker = page.getByRole('dialog', { name: 'Model picker' });
    await picker.locator('.model-search input').fill('openai/gpt-5');
    await picker.getByRole('button', { name: /Save “openai\/gpt-5”/ }).click();
    await second.getByText(/gpt-5/i).first().waitFor();
    ok((await second.innerText()).toLowerCase().includes('gpt-5'), 'the second reviewer has a distinct selected model');

    await page.getByRole('button', { name: '+ Add model', exact: true }).click();
    eq(await page.locator('.code-prreview-model-row').count(), 3, 'a third reviewer can be added');
    eq(await page.getByRole('button', { name: '+ Add model', exact: true }).count(), 0, 'the cap is three reviewers');
    await page.getByRole('button', { name: 'Remove reviewer 3', exact: true }).click();
    eq(await page.locator('.code-prreview-model-row').count(), 2, 'a reviewer can be removed before starting');
    eq(await page.locator('.code-prreview-unified-block').count(), 1, 'the final review has its own selector beneath the reviewer cards');
    const finalCopy = await page.locator('.code-prreview-unified-copy').innerText();
    ok(/final review/i.test(finalCopy) && /original parallel review findings/i.test(finalCopy), 'the setup explains that the final review takes the original parallel review findings into account');
    const lastReviewerBox = await page.locator('.code-prreview-model-row').last().boundingBox();
    const unifiedBox = await page.locator('.code-prreview-unified-block').boundingBox();
    ok(Boolean(lastReviewerBox && unifiedBox && unifiedBox.y >= lastReviewerBox.y + lastReviewerBox.height), 'the final review selector sits below the parallel reviewer cards');
    ok(!(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), 'the fourth picker does not overflow the setup');
    eq(await page.locator('.code-prreview-unified-block .code-prreview-unified-effort-line').count(), 1, 'the final review picker has its own effort row');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'pr-review-setup.png'), fullPage: true });

    await page.getByRole('button', { name: /^Start PR Review/ }).click();
    await page.locator('.code-prreview-agent').first().waitFor();
    eq(await page.locator('.code-prreview-agent').count(), 2, 'Start creates two independent review columns');
    const firstBox = await page.locator('.code-prreview-agent').nth(0).boundingBox();
    const secondBox = await page.locator('.code-prreview-agent').nth(1).boundingBox();
    ok(firstBox && secondBox && firstBox.x + firstBox.width <= secondBox.x && Math.abs(firstBox.y - secondBox.y) < 2, 'the two reviewers are genuinely side by side');
    ok(!(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)), 'the parallel workspace does not overflow the window horizontally');
    ok((await page.locator('.code-prreview-workspace-head').innerText()).includes('o/r#1'), 'the workspace names the PR');
    ok(await page.locator('.code-chat-composer textarea').isVisible(), 'the composer stays available while reviewers run');
    const transcript = page.locator('.code-chat-messages');
    const composer = page.locator('.code-chat-composer');
    const transcriptWidth = async () => (await transcript.boundingBox())?.width ?? 0;
    const composerWidth = async () => (await composer.boundingBox())?.width ?? 0;
    const twoReviewerWidth = await transcriptWidth();
    const twoComposerWidth = await composerWidth();
    ok(twoReviewerWidth > twoComposerWidth + 40, `two reviewers keep the wide parallel-workspace layout (${twoReviewerWidth}px transcript, ${twoComposerWidth}px composer)`);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'pr-review-parallel.png'), fullPage: true });

    // The providers are not needed for this layout test. Stop any lanes still live.
    const stopButtons = page.locator('.code-prreview-agent-head button');
    for (let index = 0; index < 2 && (await stopButtons.count()) > 0; index += 1) await stopButtons.first().click();
    await page.getByText('Final review waits for all reviewers to finish.').waitFor();
    eq(await page.locator('.code-prreview-synthesis.is-running').count(), 0, '🔴 stopping reviewers never starts the final review before they are finished');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'pr-review-waiting-for-reviewers.png'), fullPage: true });

    await page.locator('.code-chat-composer textarea').fill('Compare these findings');
    await page.locator('.code-chat-composer textarea').press('Enter');
    // This layout-only harness has no working provider for the automatic parent pass.
    // Stop it so the queued follow-up drains; the fake-provider e2e covers synthesis itself.
    const stopSynthesis = page.locator('.code-chat-composer .composer-send.stop');
    if (await stopSynthesis.count()) await stopSynthesis.click();
    await page.getByText('Final review & follow-up', { exact: true }).waitFor();
    eq(await page.locator('.code-prreview-has-batch > .turn .msg.user').count(), 1, 'the follow-up is ONE parent thread below the review columns');
    ok((await page.locator('.code-prreview-has-batch > .turn').last().innerText()).includes('Compare these findings'), 'the follow-up message renders below the parallel findings');
    ok(await page.locator('.code-chat-composer textarea').isVisible(), 'and the composer remains available afterwards');

    await page.waitForTimeout(600);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('chatoss.code.chats.v1') || '[]'));
    const parent = saved.find((conversation) => conversation.prReviewBatch?.label === 'o/r#1');
    eq(parent?.prReviewBatch?.agents.length, 2, 'the parent persists both reviewer links');
    eq(saved.filter((conversation) => conversation.prReviewParentId === parent?.id).length, 2, 'both reviewer children persist their parent link');

    await page.addInitScript(() => {
        try { localStorage.clear(); } catch { /* about:blank has no storage */ }
    });
    const newReview = async () => {
        // Start each lineup from a clean app state; an earlier live parent can otherwise
        // make New chat reuse a blank conversation instead of opening another setup.
        await page.evaluate(() => localStorage.clear());
        await page.reload();
        await page.waitForTimeout(2200);
        await page.locator('.mode-pill').first().click();
        await page.getByRole('menuitemradio', { name: /PR Review/ }).click();
        await page.getByRole('heading', { name: 'Review a pull request', exact: true }).waitFor();
        await page.getByRole('textbox', { name: 'Pull request URL' }).fill('https://github.com/o/r/pull/1');
    };

    await newReview();
    while ((await page.locator('.code-prreview-model-row').count()) < 3) {
        await page.getByRole('button', { name: '+ Add model', exact: true }).click();
    }
    for (let index = 0; index < 3; index += 1) {
        const row = page.locator('.code-prreview-model-row').nth(index);
        await row.locator('.model-selector').getByRole('button').first().click();
        const picker = page.getByRole('dialog', { name: 'Model picker' });
        const model = `openai/reviewer-${index + 1}`;
        await picker.locator('.model-search input').fill(model);
        await picker.getByRole('button', { name: new RegExp(`Save “${model}”`) }).click();
        await row.getByText(new RegExp(`reviewer-${index + 1}`, 'i')).first().waitFor();
    }
    await page.getByRole('button', { name: /^Start PR Review/ }).click();
    await page.locator('.code-prreview-agent').nth(2).waitFor();
    eq(await page.locator('.code-prreview-agent').count(), 3, 'three reviewers can be started');
    eq(await transcriptWidth(), twoReviewerWidth, 'three reviewers use exactly the same workspace width as two');

    await newReview();
    while ((await page.locator('.code-prreview-model-row').count()) > 1) {
        const count = await page.locator('.code-prreview-model-row').count();
        await page.getByRole('button', { name: `Remove reviewer ${count}`, exact: true }).click();
    }
    eq(await page.locator('.code-prreview-model-row').count(), 1, 'the setup can be reduced to one reviewer');
    await page.getByRole('button', { name: /^Start PR Review/ }).click();
    await page.locator('.code-prreview-agent').first().waitFor();
    eq(await page.locator('.code-prreview-agent').count(), 1, 'one reviewer can be started');
    const singleWidth = await transcriptWidth();
    const normalWidth = await composerWidth();
    ok(Math.abs(singleWidth - normalWidth) < 1, `one reviewer uses the normal chat width (${singleWidth}px transcript, ${normalWidth}px composer)`);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'pr-review-single.png'), fullPage: true });

    // ── "New chat in another project" while a review is live ────────────────────────────
    // v1.36.2 owner report: the PR Review parent has ZERO messages by design (its lanes are
    // child conversations), so newChat treated it as a blank chat and re-bound it to the
    // project being opened — the whole review "moved" into the new project's sidebar instead
    // of a new conversation starting, while the lanes stayed on the original root.
    const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page2 = await ctx2.newPage();
    const pageErrors2 = [];
    page2.on('pageerror', (error) => pageErrors2.push(String(error.message).slice(0, 240)));
    await page2.addInitScript(() => {
        try {
            localStorage.setItem('chatoss.code.recentProjects.v1', JSON.stringify(['/projects/alpha', '/projects/beta']));
            localStorage.setItem('chatoss.code.openProject.v1', '/projects/alpha');
        } catch { /* about:blank has no storage */ }
    });
    await page2.goto(url);
    await page2.waitForTimeout(2200);
    await page2.locator('.mode-pill').first().click();
    await page2.getByRole('menuitemradio', { name: /PR Review/ }).click();
    await page2.getByRole('heading', { name: 'Review a pull request', exact: true }).waitFor();
    await page2.getByRole('textbox', { name: 'Pull request URL' }).fill('https://github.com/o/r/pull/1');
    await page2.getByRole('button', { name: /^Start PR Review/ }).click();
    await page2.locator('.code-prreview-agent').first().waitFor();
    await page2.waitForTimeout(600);
    const beforeSwitch = await page2.evaluate(() => JSON.parse(localStorage.getItem('chatoss.code.chats.v1') || '[]'));
    const alphaParent = beforeSwitch.find((conversation) => conversation.prReviewBatch?.label === 'o/r#1');
    ok(alphaParent?.projectRoot === '/projects/alpha', 'the review parent is bound to the project it was started in');
    eq(alphaParent?.messages?.length ?? 0, 0, 'the PR Review parent has zero messages by design');
    eq(beforeSwitch.filter((conversation) => conversation.prReviewParentId === alphaParent?.id).length, 1, 'the single reviewer lane exists as a child');

    await page2.getByRole('button', { name: 'New chat in beta' }).click();
    await page2.waitForTimeout(600);
    const afterSwitch = await page2.evaluate(() => JSON.parse(localStorage.getItem('chatoss.code.chats.v1') || '[]'));
    eq(afterSwitch.length, beforeSwitch.length + 1, 'a NEW conversation is created when starting a chat in another project');
    const fresh = afterSwitch.find((conversation) => !beforeSwitch.some((older) => older.id === conversation.id));
    ok(fresh?.projectRoot === '/projects/beta' && (fresh?.messages?.length ?? 0) === 0, 'the new chat is empty and bound to the other project');
    const keptParent = afterSwitch.find((conversation) => conversation.id === alphaParent?.id);
    ok(keptParent?.projectRoot === '/projects/alpha', 'the review parent stays bound to its own project');
    eq(keptParent?.prReviewBatch?.agents.length, 1, 'the review keeps its lane link');
    eq(
        afterSwitch.filter((conversation) => conversation.prReviewParentId === alphaParent?.id && conversation.projectRoot === '/projects/alpha').length,
        1,
        'the lane keeps its original project root',
    );
    ok(!(await page2.locator('.code-prreview-workspace').count()), 'the PR Review workspace is no longer the active chat');

    // Same-project, plain "New chat" FROM the review parent: was a silent no-op while
    // the parent had zero messages (the reuse branch returned without creating a chat).
    await page2.locator(`.conversation-row[data-conversation-id="${alphaParent?.id}"] .conversation-open`).first().click();
    await page2.waitForTimeout(500);
    ok(await page2.locator('.code-prreview-workspace').count(), 'clicking the review row reopens the PR Review workspace');
    await page2.getByRole('button', { name: 'New chat', exact: true }).click();
    // The fresh chat is now active (the workspace closes at once); wait for its persisted
    // row. The other project's blank chat is pruned once inactive ("keep at most one empty
    // chat"), so the proof of a NEW conversation is a new id with title "New chat".
    await page2.waitForFunction(() => !document.querySelector('.code-prreview-workspace'), null, { timeout: 5000 });
    await page2.waitForFunction(
        (knownIds) => {
            try {
                const chats = JSON.parse(localStorage.getItem('chatoss.code.chats.v1') || '[]');
                return chats.some((conversation) => conversation.title === 'New chat' && conversation.projectRoot === '/projects/alpha' && !knownIds.includes(conversation.id));
            } catch {
                return false;
            }
        },
        [fresh?.id, alphaParent?.id].filter(Boolean),
        { timeout: 12000 },
    );
    const afterNew = await page2.evaluate(() => JSON.parse(localStorage.getItem('chatoss.code.chats.v1') || '[]'));
    ok(afterNew.some((conversation) => conversation.title === 'New chat' && conversation.projectRoot === '/projects/alpha' && conversation.id !== fresh?.id), '"New chat" starts a fresh chat in the review’s project, not a rebind of the old blank one');
    const parentAfterNew = afterNew.find((conversation) => conversation.id === alphaParent?.id);
    ok(parentAfterNew?.projectRoot === '/projects/alpha' && (parentAfterNew?.messages?.length ?? 0) === 0, 'the review parent is untouched by “New chat”');
    ok(pageErrors2.length === 0, `no page errors during the project-switch run (${pageErrors2.join(' | ')})`);
    await ctx2.close();

    // ── Switching a chat that already has messages to PR Review shows the setup ──────────
    // v1.36.3 owner report: a conversation started in Auto kept its messages and switched
    // to PR Review mode — and showed NO PR container anywhere (the setup only rendered on
    // the blank-state welcome, so there was nowhere to enter the PR link until a new chat).
    const ctx3 = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page3 = await ctx3.newPage();
    const pageErrors3 = [];
    page3.on('pageerror', (error) => pageErrors3.push(String(error.message).slice(0, 240)));
    await page3.addInitScript(() => {
        try {
            const now = Date.now();
            localStorage.setItem('chatoss.code.recentProjects.v1', JSON.stringify(['/projects/alpha']));
            localStorage.setItem('chatoss.code.openProject.v1', '/projects/alpha');
            localStorage.setItem(
                'chatoss.code.chats.v1',
                JSON.stringify([
                    {
                        id: 'mid-conv',
                        title: 'Switch to main',
                        projectRoot: '/projects/alpha',
                        mode: 'agent',
                        messages: [
                            { id: 'm1', role: 'user', content: 'switch to main branch', timestamp: now - 2000 },
                            { id: 'm2', role: 'assistant', content: 'Done — you are on main.', timestamp: now - 1000 },
                        ],
                        createdAt: now - 3000,
                        updatedAt: now - 1000,
                        lastClickedAt: now - 1000,
                    },
                ]),
            );
        } catch { /* about:blank has no storage */ }
    });
    await page3.goto(url);
    await page3.waitForTimeout(2200);
    await page3.locator('.conversation-row[data-conversation-id="mid-conv"] .conversation-open').first().click();
    await page3.waitForTimeout(500);
    ok((await page3.locator('.code-chat-messages').innerText()).includes('switch to main branch'), 'the mid-conversation chat opens with its existing messages');
    eq(await page3.getByRole('textbox', { name: 'Pull request URL' }).count(), 0, 'Agent mode shows no PR setup');
    await page3.locator('.mode-pill').first().click();
    await page3.getByRole('menuitemradio', { name: /PR Review/ }).click();
    await page3.getByRole('heading', { name: 'Review a pull request', exact: true }).waitFor();
    ok(await page3.getByRole('textbox', { name: 'Pull request URL' }).isVisible(), 'switching the existing chat to PR Review brings the setup container on screen');
    ok((await page3.locator('.code-chat-messages').innerText()).includes('switch to main branch'), 'the earlier conversation stays in the transcript');
    ok(await page3.locator('.code-chat-composer textarea').isVisible(), 'and the composer remains below it');
    await page3.getByRole('textbox', { name: 'Pull request URL' }).fill('https://github.com/o/r/pull/2');
    await page3.getByRole('button', { name: /^Start PR Review/ }).click();
    await page3.locator('.code-prreview-agent').first().waitFor();
    ok(await page3.locator('.code-prreview-workspace').count(), 'starting the review swaps the setup for the live workspace');
    // v1.39.2: the columns stay where the setup form stood — BELOW the chat that was already
    // there — instead of jumping to the top of the transcript.
    const chatTurnBox = await page3.locator('.code-chat-messages .turn').first().boundingBox();
    const reviewBox = await page3.locator('.code-prreview-workspace').first().boundingBox();
    ok(Boolean(chatTurnBox && reviewBox && chatTurnBox.y < reviewBox.y), 'the pre-review conversation stays ABOVE the review columns (the review is the next part of the conversation)');
    ok((await page3.locator('.code-chat-messages').innerText()).includes('switch to main branch'), 'the pre-review conversation is still in the transcript');
    ok(!/final review & follow-up/i.test(await page3.locator('.code-chat-messages').innerText()), 'the pre-review chat is NOT labelled the final-review/follow-up thread — that divider belongs below the columns, once a final review exists');
    ok(pageErrors3.length === 0, `no page errors during the mid-conversation switch (${pageErrors3.join(' | ')})`);
    await ctx3.close();

    ok(pageErrors.length === 0, `no page errors during the run (${pageErrors.join(' | ')})`);
    console.log(`\ne2e-pr-review-workspace: ${checks} checks passed against the built bundle.`);
} catch (error) {
    console.error(`\ne2e-pr-review-workspace: FAIL — ${error.message}`);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'pr-review-workspace-failure.png'), fullPage: true }).catch(() => {});
    console.error(`visible page text: ${(await page.locator('body').innerText()).slice(0, 1200).replace(/\n+/g, ' | ')}`);
    const reviewState = await page.evaluate(() => {
        const saved = JSON.parse(localStorage.getItem('chatoss.code.chats.v1') || '[]');
        return saved.filter((conversation) => conversation.prReviewBatch || conversation.prReviewParentId).map((conversation) => ({
            id: conversation.id,
            parent: conversation.prReviewParentId,
            synthesis: conversation.prReviewBatch?.synthesis,
            messages: conversation.messages?.map((message) => ({ role: message.role, hidden: message.hidden, content: message.content?.slice(0, 180), synthesis: message.prReviewSynthesisRound, findings: message.prReviewFindings })),
        }));
    }).catch(() => null);
    if (reviewState) console.error(`review state: ${JSON.stringify(reviewState).slice(0, 5000)}`);
    if (pageErrors.length) console.error(`page errors: ${pageErrors.slice(0, 3).join(' | ')}`);
    process.exitCode = 1;
} finally {
    await browser.close().catch(() => {});
    server.close();
}
