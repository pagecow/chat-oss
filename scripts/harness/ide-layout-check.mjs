// scripts/harness/ide-layout-check.mjs — verification harness for the Code app's
// IDE view (Agent | IDE toggle, Explorer | editor | chat grid, bottom terminal,
// file tabs). Serves dist/ and drives the REAL bundle in headless Chromium.
// The browser has no Tauri bridge, so git/file reads no-op; the checks cover
// layout geometry, toggles and the tab strip's pure-React behaviour.
//
// Usage: npm run build && node scripts/harness/ide-layout-check.mjs [--shots=DIR]
// Needs `npm install` + Playwright's Chromium (`npx playwright install chromium`).

import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST = join(ROOT, 'dist');
const shotsArg = process.argv.find((arg) => arg.startsWith('--shots='));
const SHOTS = shotsArg ? shotsArg.slice('--shots='.length) : join(ROOT, 'tmp/scratch/shots');
mkdirSync(SHOTS, { recursive: true });

const TYPES = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.json': 'application/json',
    '.woff2': 'font/woff2',
    '.map': 'application/json',
};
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

const { chromium } = await import('playwright');
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(String(error.message).slice(0, 200)));

let checks = 0;
const ok = (cond, msg) => {
    assert.ok(cond, msg);
    checks += 1;
    console.log(`  ✓ ${msg}`);
};
const shot = async (name) => {
    await page.screenshot({ path: join(SHOTS, `${name}.png`) });
    console.log(`    (shot ${name}.png)`);
};
const rectOf = (sel) =>
    page.evaluate((s) => {
        const el = document.querySelector(s);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    }, sel);

try {
    console.log('0. boot + Code section');
    await page.goto(url);
    await page.waitForTimeout(2500);
    await page.getByRole('tablist', { name: 'Section' }).getByRole('tab', { name: 'Code', exact: true }).click();
    await page.waitForTimeout(1200);
    ok((await page.locator('.code-shell').count()) === 1, 'the Code shell mounted');

    console.log('1. the Agent | IDE toggle sits right of the sidebar toggle');
    const sidebarToggle = await rectOf('.window-controls .win-btn');
    const toggle = await rectOf('.code-layout-toggle');
    const toggleRight = await page.evaluate(() => document.querySelector('.code-layout-toggle').getBoundingClientRect().right);
    const toggleParentRight = await page.evaluate(() => document.querySelector('.window-controls').getBoundingClientRect().right);
    ok(toggle && toggle.width > 80, 'the Agent | IDE segmented control rendered');
    ok(toggle.left >= sidebarToggle.right, 'the toggle sits to the RIGHT of the sidebar toggle');
    ok(toggleRight <= toggleParentRight + 1, 'the toggle fits inside the title bar row');
    ok((await page.locator('.code-layout-toggle-btn[aria-selected="true"]').textContent()) === 'Agent', 'Agent is selected by default');
    ok((await page.locator('.code-shell--ide').count()) === 0, 'the shell is NOT in the IDE grid by default');

    console.log('2. switching to IDE re-lattices the shell');
    await page.locator('.code-layout-toggle-btn', { hasText: 'IDE' }).click();
    await page.waitForTimeout(600);
    ok((await page.locator('.code-shell--ide').count()) === 1, '.code-shell--ide applied');
    ok((await page.locator('.code-layout-toggle-btn[aria-selected="true"]').textContent()) === 'IDE', 'IDE is selected');
    const headerChrome = await page.evaluate(() => {
        const band = document.querySelector('.code-ide-titlebar-band').getBoundingClientRect();
        const toggle = document.querySelector('.code-layout-toggle').getBoundingClientRect();
        const project = document.querySelector('.code-ide-project-selector').getBoundingClientRect();
        const corner = document.querySelector('.code-window-controls-right').getBoundingClientRect();
        const hit = document.elementFromPoint((project.right + corner.left) / 2, band.top + 15);
        const centerOf = (selector) => {
            const el = document.querySelector(selector);
            if (!el) return null;
            const rect = el.getBoundingClientRect();
            return (rect.top + rect.bottom) / 2;
        };
        const textCenterOf = (selector) => {
            const el = document.querySelector(selector);
            if (!el) return null;
            const range = document.createRange();
            range.selectNodeContents(el);
            const rect = range.getBoundingClientRect();
            return (rect.top + rect.bottom) / 2;
        };
        const bandCenter = (band.top + band.bottom) / 2;
        const centers = {
            leftIcon: centerOf('.window-controls .win-btn'),
            toggle: centerOf('.code-layout-toggle'),
            toggleText: textCenterOf('.code-layout-toggle-btn.active'),
            project: centerOf('.code-ide-project-selector > button'),
            projectText: textCenterOf('.code-ide-project-selector .code-explorer-switcher-name'),
            rightIcons: centerOf('.code-window-controls-right .code-tool-btn'),
            newTask: centerOf('.new-task-trigger'),
            band: bandCenter,
        };
        return {
            topGap: toggle.top - band.top,
            bottomGap: band.bottom - toggle.bottom,
            toggleHeight: toggle.height,
            centers,
            allCentered: Object.values(centers).every((value) => value !== null && Math.abs(value - bandCenter) <= 0.5),
            leftDrag: document.querySelector('.window-controls').hasAttribute('data-tauri-drag-region'),
            bandDrag: document.querySelector('.code-ide-titlebar-band').hasAttribute('data-tauri-drag-region'),
            rightDrag: document.querySelector('.code-window-controls-right').hasAttribute('data-tauri-drag-region'),
            emptyHeaderHit: hit ? `${hit.tagName}.${hit.className}` : 'none',
            emptyHeaderDrags: Boolean(hit?.hasAttribute('data-tauri-drag-region')),
        };
    });
    ok(headerChrome.toggleHeight === 24 && headerChrome.topGap >= 4 && headerChrome.bottomGap >= 4, 'Agent | IDE has a 24px track with at least 4px top and bottom breathing room');
    ok(headerChrome.allCentered, `every title-bar control shares the header centre (${Object.entries(headerChrome.centers).map(([name, value]) => `${name}=${value.toFixed(1)}`).join(', ')})`);
    ok(headerChrome.leftDrag && headerChrome.bandDrag && headerChrome.rightDrag, 'all empty IDE header regions carry the native window-drag marker');
    ok(headerChrome.emptyHeaderDrags, `the actual empty header hit target starts a window drag (${headerChrome.emptyHeaderHit})`);
    ok((await page.locator('.code-ide-activity [role="tab"]').count()) === 3, 'the IDE activity bar has Explorer, Search and Source Control');
    const quietToggle = await page.evaluate(() => {
        const style = getComputedStyle(document.querySelector('.code-layout-toggle'));
        return {
            background: style.backgroundColor,
            border: style.borderTopWidth,
            separator: document.querySelectorAll('.code-layout-toggle-separator').length,
        };
    });
    ok(quietToggle.background === 'rgba(0, 0, 0, 0)' && quietToggle.border === '0px' && quietToggle.separator === 1, 'the layout toggle is unframed with a | separator');
    await page.getByRole('tab', { name: 'Search project files', exact: true }).click();
    await page.waitForTimeout(200);
    ok((await page.locator('.code-ide-search:not(.is-hidden)').count()) === 1 && (await page.locator('.code-explorer').count()) === 0, 'Search replaces the Explorer panel without changing the grid');
    await page.getByRole('tab', { name: 'Source Control', exact: true }).click();
    await page.waitForTimeout(200);
    ok((await page.locator('.code-source').count()) === 1 && (await page.locator('.code-explorer').count()) === 0, 'Source Control replaces the Explorer panel without changing the grid');
    const explorerBorder = await page.evaluate(() => getComputedStyle(document.querySelector('.code-sidebar')).borderRightWidth);
    ok(explorerBorder === '0px', 'the Explorer separator is content-only rather than a full-height border');
    await page.getByRole('tab', { name: 'Explorer', exact: true }).click();
    await page.waitForTimeout(200);
    ok((await page.locator('.code-ide-chats-toggle').getAttribute('aria-expanded')) === 'false', 'Conversations is collapsed by default in a fresh IDE session');
    ok((await page.locator('.code-ide-chats-list').count()) === 0, 'the default-closed Conversations section renders no list');
    ok((await page.locator('.code-ide-chats-head .code-ide-chats-new[aria-label="New chat"]').count()) === 1, 'New chat stays available in the collapsed Conversations row');
    const ide = await page.evaluate(() => {
        const rect = (s) => {
            const el = document.querySelector(s);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        return {
            sidebar: rect('.code-sidebar'),
            editor: rect('.code-ide-editor'),
            chat: rect('.code-chat-pane-wrapper'),
            chatPane: rect('.code-chat-pane'),
            explorer: rect('.code-explorer'),
            resize: rect('.code-ide-resize'),
            cols: getComputedStyle(document.querySelector('.code-shell')).gridTemplateColumns,
        };
    });
    console.log('   ', JSON.stringify(ide.cols), 'sidebar→editor→chat');
    ok(ide.editor && ide.editor.width > 300, 'the editor column rendered with width');
    ok(Math.abs(ide.sidebar.right - ide.editor.left) < 1, 'the sidebar ends exactly where the editor begins (in flow, no overlay)');
    ok(Math.abs(ide.editor.right - ide.chat.left) < 1, 'the editor ends exactly where the chat begins');
    ok(ide.chat.width > 300, 'the chat column keeps a usable width');
    ok(ide.explorer && ide.explorer.top >= ide.sidebar.top, 'the Explorer section rendered in the sidebar');
    ok(ide.explorer.height > 100, 'the Explorer gets the remaining sidebar height');
    ok(ide.resize && ide.resize.width === 10, 'the chat resize handle rendered between editor and chat');
    const rowChrome = await page.evaluate(() => {
        const rect = (selector) => {
            const r = document.querySelector(selector).getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height };
        };
        const sidebar = document.querySelector('.code-sidebar');
        const chat = document.querySelector('.code-chat-pane-wrapper');
        const conversations = document.querySelector('.code-ide-chats-head');
        const conversationsStyle = getComputedStyle(conversations);
        const chatBox = chat.getBoundingClientRect();
        return {
            tabs: rect('.code-ide-tabstrip'),
            conversations: rect('.code-ide-chats-head'),
            conversationsRule: conversationsStyle.borderBottomWidth,
            chatLeft: chatBox.left,
            chatRight: chatBox.right,
            sidebarBorder: getComputedStyle(sidebar).borderRightWidth,
            sidebarRuleTop: getComputedStyle(sidebar, '::after').top,
            sidebarRuleBottom: getComputedStyle(sidebar, '::after').bottom,
            chatBorder: getComputedStyle(chat).borderLeftWidth,
            chatRuleTop: getComputedStyle(chat, '::before').top,
            chatRuleBottom: getComputedStyle(chat, '::before').bottom,
        };
    });
    console.log('    row chrome', JSON.stringify(rowChrome));
    ok(Math.abs(rowChrome.tabs.top - rowChrome.conversations.top) < 1 && Math.abs(rowChrome.tabs.bottom - rowChrome.conversations.bottom) < 1, 'editor tabs and Conversations share exact top and bottom border positions');
    ok(rowChrome.conversationsRule === '1px' && Math.abs(rowChrome.conversations.left - rowChrome.chatLeft) < 1 && Math.abs(rowChrome.conversations.right - rowChrome.chatRight) < 1, 'the Conversations divider reaches both chat-column borders');
    ok(rowChrome.sidebarBorder === '0px' && rowChrome.sidebarRuleTop === '36px' && rowChrome.sidebarRuleBottom === '0px', 'the Explorer separator starts below the header');
    ok(rowChrome.chatBorder === '0px' && rowChrome.chatRuleTop === '36px' && rowChrome.chatRuleBottom === '0px', 'the chat separator starts below the header');
    ok(await page.evaluate(() => localStorage.getItem('chatoss.code.layoutMode.v1') === 'ide'), 'the choice is persisted');
    await shot('ide-default');

    console.log('3. ⌘J docks the terminal at the bottom (and closes it again)');
    await page.keyboard.press('Meta+j');
    await page.waitForTimeout(500);
    const termOpen = await rectOf('.code-ide-terminal.is-open');
    const shellBox = await rectOf('.code-shell');
    ok(termOpen && termOpen.height > 100, 'the bottom terminal panel opened');
    ok(termOpen.left === 0 && termOpen.right === 1280, 'the terminal spans the full shell width');
    ok(Math.abs(termOpen.bottom - shellBox.bottom) < 1 && termOpen.height < shellBox.height / 2, 'the terminal sits at the bottom of the shell (a minority of its height)');
    ok(await page.evaluate(() => document.querySelector('.code-shell').classList.contains('code-shell--ide-terminal-open')), 'the shell grew a second grid row');
    ok(await page.evaluate(() => document.querySelector('.code-ide-editor').getBoundingClientRect().bottom <= document.querySelector('.code-ide-terminal').getBoundingClientRect().top + 1), 'the editor column ends where the terminal begins (no overlap)');
    await shot('ide-terminal');
    await page.keyboard.press('Meta+j');
    await page.waitForTimeout(400);
    ok((await page.locator('.code-ide-terminal.is-open').count()) === 0, '⌘J again closed the terminal');

    console.log('4. the tab strip renders and the Follow / Plan controls exist — files only');
    ok((await page.locator('.code-ide-tabstrip').count()) === 1, 'the tab strip rendered');
    ok((await page.locator('.code-ide-tabstrip-empty').count()) === 1, 'the empty state reads "No open files"');
    // 🔴 The owner's rule: the middle section is FILES. Changes and Kanban are
    // toggled from the top-right corner cluster only — never duplicated here.
    ok((await page.locator('.code-ide-strip-btn[title^="Changes"]').count()) === 0, 'no Changes icon in the editor strip');
    ok((await page.locator('.code-ide-strip-btn[title^="Kanban"]').count()) === 0, 'no Kanban icon in the editor strip');
    ok((await page.locator('.code-ide-strip-btn[title="Plan"]').count()) <= 1, 'the optional Plan affordance renders at most once');
    ok((await page.locator('.code-ide-strip-btn[aria-label="Quick Open"]').count()) === 1, 'Quick Open is available without a keyboard shortcut');
    ok((await page.locator('.code-ide-strip-btn[aria-label^="Minimap "]').count()) === 1, 'the adaptive/manual minimap control is available');
    ok((await page.locator('.new-task-trigger').count()) === 1, 'the New task + trigger rendered');
    ok((await page.locator('.new-task-label').count()) === 0, 'New task is icon-only (no text label)');
    ok((await page.locator('.new-task-trigger').getAttribute('title')) === 'New task', 'New task shows its label on hover');
    ok((await page.locator('.new-task-trigger').getAttribute('aria-label')) === 'New task', 'New task is labelled for screen readers');
    // The IDE sidebar is the Explorer: the chat lists (Pinned / project groups)
    // are NOT rendered at all — `hidden` alone is not enough, because the author
    // `display` rule on `.code-projects` outranks the UA `[hidden]` rule.
    ok((await page.locator('.code-projects').count()) === 0, 'the IDE sidebar does not render the projects nav');
    ok((await page.locator('.code-projects-head').count()) === 0, 'no PROJECTS heading in the IDE sidebar');
    ok((await page.locator('.code-pinned').count()) === 0, 'no PINNED section in the IDE sidebar');
    ok((await page.locator('.code-explorer-switcher').count()) === 1, 'the Explorer header keeps the project switcher');
    ok((await page.evaluate(() => getComputedStyle(document.querySelector('.code-explorer-tree')).overflowY)) === 'auto', 'the Explorer tree scrolls');

    // 🔴 The reported "I select a file and can't see it in the middle" bug:
    // IDE-style CodeEditor renders NO toolbar, but the base `.code-editor` grid
    // still reserved a 36px first row, so Monaco landed in a 36px strip and the
    // rest of the column was empty. Probe the real stylesheet with a synthetic
    // node (the browser has no Tauri bridge, so no real tab can open).
    const monacoRows = await page.evaluate(() => {
        const host = document.createElement('div');
        host.className = 'code-ide-body';
        host.style.cssText = 'position:fixed;left:0;top:0;width:600px;height:400px;';
        const wrap = document.createElement('div');
        wrap.className = 'code-ide-monaco';
        const editor = document.createElement('div');
        editor.className = 'code-editor code-editor--ide';
        const inner = document.createElement('div');
        inner.style.cssText = 'height:100%;';
        editor.appendChild(inner);
        wrap.appendChild(editor);
        host.appendChild(wrap);
        document.body.appendChild(host);
        const row = getComputedStyle(editor).gridTemplateRows;
        const innerHeight = inner.getBoundingClientRect().height;
        host.remove();
        return { row, innerHeight };
    });
    ok(monacoRows.innerHeight > 380, `an IDE-style editor fills its column, not a 36px strip (got ${Math.round(monacoRows.innerHeight)}px of 400)`);
    // Breadcrumbs + review controls are real rows, not layers over the first lines.
    const editorStack = await page.evaluate(() => {
        const host = document.createElement('div');
        host.className = 'code-ide-body';
        host.style.cssText = 'position:fixed;left:0;top:0;width:600px;height:400px;';
        const crumbs = document.createElement('nav');
        crumbs.className = 'code-ide-breadcrumbs';
        const review = document.createElement('div');
        review.className = 'code-ide-changebar';
        review.textContent = 'Agent changed line 4';
        const monaco = document.createElement('div');
        monaco.className = 'code-ide-monaco';
        host.append(crumbs, review, monaco);
        document.body.appendChild(host);
        const hostRect = host.getBoundingClientRect();
        const code = monaco.getBoundingClientRect();
        const result = { codeTop: code.top - hostRect.top, codeHeight: code.height, hostHeight: hostRect.height };
        host.remove();
        return result;
    });
    ok(editorStack.codeTop >= 56 && editorStack.codeHeight < editorStack.hostHeight - 50, 'breadcrumbs and the review bar reserve rows instead of covering Monaco');

    // The new controls are exercised through their real events. No desktop bridge is
    // needed to check modal containment, keyboard dismissal, or the preference cycle.
    await page.keyboard.press('Meta+p');
    await page.waitForTimeout(200);
    ok((await page.locator('.code-ide-editor > .code-quick-open-layer .code-quick-open').count()) === 1, 'Cmd/Ctrl+P opens Quick Open inside the editor column');
    ok((await page.locator('.code-quick-open-input input').evaluate((input) => input === document.activeElement)), 'Quick Open focuses its search input');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(120);
    ok((await page.locator('.code-quick-open').count()) === 0, 'Escape closes Quick Open');
    const minimap = page.locator('.code-ide-strip-btn[aria-label^="Minimap "]');
    ok((await minimap.getAttribute('aria-pressed')) === 'false', 'Auto hides the minimap in the narrow 540px editor');
    await minimap.click();
    ok((await minimap.getAttribute('aria-pressed')) === 'true', 'the first minimap click forces it on');
    await minimap.click();
    ok((await minimap.getAttribute('aria-pressed')) === 'false' && (await minimap.getAttribute('aria-label')).startsWith('Minimap off'), 'the second minimap click forces it off');
    await minimap.click();
    ok((await minimap.getAttribute('aria-label')).startsWith('Minimap auto'), 'the third minimap click restores Auto');

    const chatsToggle = page.locator('.code-ide-chats-toggle');
    await chatsToggle.click();
    ok((await chatsToggle.getAttribute('aria-expanded')) === 'true' && (await page.locator('.code-ide-chats-list').count()) === 1, 'expanding restores the five-row conversation window');
    ok(await page.evaluate(() => localStorage.getItem('chatoss.code.ide.conversationsCollapsed.v1') === 'false'), 'an explicitly expanded Conversations preference persists');
    await chatsToggle.click();
    ok((await chatsToggle.getAttribute('aria-expanded')) === 'false' && (await page.locator('.code-ide-chats-list').count()) === 0, 'Conversations collapses to reclaim vertical space');
    ok(await page.evaluate(() => localStorage.getItem('chatoss.code.ide.conversationsCollapsed.v1') === 'true'), 'the collapsed Conversations preference persists');
    await chatsToggle.click();
    ok((await page.locator('.code-ide-chats-list').count()) === 1, 'a second expansion reopens the conversation browser');
    const chatSearch = page.locator('.code-ide-chats-search input');
    await chatSearch.fill('needle');
    await chatSearch.press('Escape');
    ok((await chatSearch.inputValue()) === '', 'Escape clears conversation search before collapsing');

    // A real element under the IDE shell proves earlier user prompts are not sticky.
    const stickyProbe = await page.evaluate(() => {
        const pane = document.querySelector('.code-shell--ide .code-chat-pane');
        let host = document.querySelector('.code-shell--ide .code-chat-messages');
        let createdHost = false;
        if (!host && pane) {
            host = document.createElement('div');
            host.className = 'code-chat-messages';
            pane.appendChild(host);
            createdHost = true;
        }
        const turn = document.createElement('div');
        turn.className = 'turn ide-harness-turn';
        const prompt = document.createElement('div');
        prompt.className = 'msg user';
        turn.appendChild(prompt);
        host?.appendChild(turn);
        const position = getComputedStyle(prompt).position;
        const zIndex = getComputedStyle(prompt).zIndex;
        const matchesRealSelector = prompt.matches('.code-shell--ide .code-chat-messages .turn .msg.user');
        turn.remove();
        if (createdHost) host?.remove();
        return { position, zIndex, matchesRealSelector };
    });
    console.log('    sticky probe', JSON.stringify(stickyProbe));
    ok(stickyProbe.matchesRealSelector && stickyProbe.position === 'static' && stickyProbe.zIndex === 'auto', 'IDE previous prompts scroll normally instead of floating at the top');

    // IDE sidebar: no tall action list, mode tabs or separate four-icon toolbar.
    // Project/workspace context belongs beside Agent | IDE; New chat belongs to
    // the right column's Conversations row.
    ok((await page.locator('.code-sidebar-actions').count()) === 0, 'IDE does not render the tall sidebar action list');
    ok((await page.locator('.code-sidebar-mode-toggle').count()) === 0, 'IDE does not render the Code / Create / Remix mode tabs');
    ok((await page.locator('.code-ide-toolbar').count()) === 0, 'the old four-icon Explorer toolbar is gone');
    const ideProject = page.locator('.window-controls .code-ide-project-selector');
    ok((await ideProject.count()) === 1, 'the project selector sits in the title bar');
    const projectBox = await rectOf('.window-controls .code-ide-project-selector');
    ok(projectBox.left >= toggleRight && projectBox.right <= (await rectOf('.code-window-controls-right')).left + 1, 'the project selector is right of Agent | IDE and clears the right toolbar');
    ok((await page.locator('.code-explorer-head .code-explorer-switcher').count()) === 0, 'the Explorer header no longer duplicates the project selector');
    await ideProject.locator('.code-explorer-switcher-btn').click();
    const projectMenu = page.locator('.code-ide-project-menu');
    ok((await projectMenu.count()) === 1, 'the title-bar project selector opens its workspace menu');
    const projectActions = await projectMenu.locator('[role="menuitem"]').allInnerTexts();
    ok(['Open folder…', 'New folder…', 'Worktrees'].every((label) => projectActions.some((text) => text.includes(label))), 'Open folder / New folder / Worktrees live in the project menu');
    await page.keyboard.press('Escape');
    const newChatBox = await rectOf('.code-ide-chats-new');
    const chatsHeadBox = await rectOf('.code-ide-chats-head');
    ok(newChatBox && chatsHeadBox && newChatBox.right <= chatsHeadBox.right && newChatBox.left > chatsHeadBox.left, 'New chat is aligned to the right of the Conversations row');

    const divider = await page.evaluate(() => {
        const shell = document.querySelector('.code-shell');
        const style = getComputedStyle(shell, '::before');
        const shellBox = shell.getBoundingClientRect();
        const explorer = document.querySelector('.code-explorer').getBoundingClientRect();
        return { content: style.content, height: parseFloat(style.height), width: parseFloat(style.width), top: parseFloat(style.top), shellWidth: shellBox.width, explorerTop: explorer.top - shellBox.top };
    });
    ok(divider.content !== 'none' && divider.height === 1 && Math.abs(divider.width - divider.shellWidth) < 1 && divider.top === 35, 'one continuous 1px divider spans the shared IDE header');
    ok(divider.explorerTop >= 36, 'the Explorer starts immediately below the shared title bar');
    // OpenEditors renders only when tabs exist (VS Code hides it too), so its
    // DOM presence can't be asserted in the empty preview. ideNavigation checks the
    // source order; the injected probe below checks the real height contract.

    // Open Editors owns its height: inject a real section with several rows and a
    // tall tree, then measure. It must not be shrunk to nothing by the tree.
    const openEditorsProbe = await page.evaluate(() => {
        const explorer = document.querySelector('.code-explorer');
        const tree = explorer?.querySelector('.code-explorer-tree');
        if (!explorer || !tree) return null;
        const section = document.createElement('section');
        section.className = 'code-open-editors';
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'code-open-editors-toggle';
        toggle.textContent = 'Open Editors';
        const list = document.createElement('div');
        list.className = 'code-open-editors-list';
        for (let i = 0; i < 3; i += 1) {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'code-open-editor-row';
            row.textContent = `file-${i}.tsx`;
            list.appendChild(row);
        }
        section.append(toggle, list);
        explorer.insertBefore(section, tree);
        const rect = section.getBoundingClientRect();
        const rowHeights = [...list.querySelectorAll('.code-open-editor-row')].map((row) => row.getBoundingClientRect().height);
        const result = {
            height: Math.round(rect.height),
            visibleRows: rowHeights.filter((height) => height > 0).length,
            flexShrink: getComputedStyle(section).flexShrink,
        };
        section.remove();
        return result;
    });
    console.log('    Open Editors probe', JSON.stringify(openEditorsProbe));
    ok(openEditorsProbe && openEditorsProbe.flexShrink === '0' && openEditorsProbe.visibleRows === 3 && openEditorsProbe.height >= 100, 'Open Editors keeps its rows visible instead of collapsing under the tree');

    console.log('4a. Explorer drag, keyboard sizing, persistence and reset');
    const explorerResize = page.locator('.code-ide-sidebar-resize');
    ok((await explorerResize.count()) === 1 && (await explorerResize.getAttribute('aria-valuenow')) === '300', 'the Explorer resize handle starts at the existing 300px minimum');
    let explorerHandle = await rectOf('.code-ide-sidebar-resize');
    await page.mouse.move(explorerHandle.left + explorerHandle.width / 2, explorerHandle.top + 160);
    await page.mouse.down();
    await page.mouse.move(explorerHandle.left + explorerHandle.width / 2 + 120, explorerHandle.top + 160, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    const wideExplorer = await page.evaluate(() => ({
        sidebar: document.querySelector('.code-sidebar').getBoundingClientRect().width,
        editor: document.querySelector('.code-ide-editor').getBoundingClientRect().width,
        chat: document.querySelector('.code-chat-pane-wrapper').getBoundingClientRect().width,
        stored: Number(localStorage.getItem('chatoss.code.ideSidebarWidth.v1')),
        value: document.querySelector('.code-ide-sidebar-resize').getAttribute('aria-valuenow'),
    }));
    console.log('    widened Explorer', JSON.stringify(wideExplorer));
    ok(wideExplorer.sidebar === 420 && wideExplorer.stored === 420 && wideExplorer.value === '420', 'dragging grows the Explorer by 120px and persists its width');
    ok(wideExplorer.editor >= 400 && wideExplorer.chat >= 360, 'widening the Explorer preserves the editor and chat floors');

    explorerHandle = await rectOf('.code-ide-sidebar-resize');
    await page.mouse.move(explorerHandle.left + explorerHandle.width / 2, explorerHandle.top + 160);
    await page.mouse.down();
    await page.mouse.move(200, explorerHandle.top + 160, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    ok((await explorerResize.getAttribute('aria-valuenow')) === '300', 'dragging left returns the Explorer to its 300px minimum without crushing it');

    await explorerResize.press('ArrowRight');
    ok((await explorerResize.getAttribute('aria-valuenow')) === '316', 'ArrowRight widens the focused Explorer separator');
    await explorerResize.press('ArrowLeft');
    ok((await explorerResize.getAttribute('aria-valuenow')) === '300', 'ArrowLeft narrows it back to the minimum');
    await explorerResize.press('ArrowRight');
    await explorerResize.dblclick();
    await page.waitForTimeout(300);
    ok((await explorerResize.getAttribute('aria-valuenow')) === '300', 'double-click resets the Explorer to its default width');

    // The Changes view opens from the CORNER (there is no strip button any more).
    console.log('4b. every corner toolbar icon is a true toggle');
    const toolBtn = (label) => page.locator(`.code-tool-btn[aria-label^="${label}"]`);
    await toolBtn('Changes').click();
    await page.waitForTimeout(300);
    ok((await page.locator('.code-changes').count()) === 1, 'the corner Changes icon opened the view');
    ok((await toolBtn('Changes').getAttribute('aria-pressed')) === 'true', 'the corner Changes icon reads pressed');
    await toolBtn('Changes').click();
    await page.waitForTimeout(300);
    ok((await page.locator('.code-changes').count()) === 0, 'the corner Changes icon CLOSED the view (the reported bug)');
    ok((await toolBtn('Changes').getAttribute('aria-pressed')) === 'false', 'the corner Changes icon reads unpressed again');
    await toolBtn('Kanban').click();
    await page.waitForTimeout(300);
    ok((await page.locator('.code-kanban-pane').count()) === 1, 'the corner Kanban icon opened the board view');
    await toolBtn('Kanban').click();
    await page.waitForTimeout(300);
    ok((await page.locator('.code-kanban-pane').count()) === 0, 'the corner Kanban icon closed it again');
    // The Files icon is NOT rendered in IDE view (the owner's rule: the Explorer is
    // always on screen there, so the icon has nothing to toggle); ⇧⌘F and the
    // title-bar sidebar toggle still collapse it.
    ok((await toolBtn('Files').count()) === 0, 'the Files icon is not rendered in IDE view');
    ok((await toolBtn('Changes').count()) === 1 && (await toolBtn('Kanban').count()) === 1, 'Changes + Kanban stay in the corner cluster');
    // The chat column is on the right, so its toggle belongs in the right-hand
    // cluster (left of New task / Terminal / Changes / Kanban) rather than next
    // to the traffic lights.
    ok((await page.locator('.code-window-controls-right .code-chat-toggle').count()) === 1, 'the chat toggle sits in the right-hand icon cluster');
    ok((await page.locator('.window-controls .code-chat-toggle, .window-controls [aria-label="Hide chat"], .window-controls [aria-label="Show chat"]').count()) === 0, 'the chat toggle is gone from the left window controls');

    // 🔴 The conversation list must not sit under the floating corner cluster.
    // Measured before the fix: the cluster (y 5–31) covered the search box (y 6–32).
    const listVsCorner = await page.evaluate(() => {
        const corner = document.querySelector('.code-window-controls-right').getBoundingClientRect();
        const search = document.querySelector('.code-ide-chats-search');
        if (!search) return null;
        const s = search.getBoundingClientRect();
        const overlap = !(s.right <= corner.left || s.left >= corner.right || s.bottom <= corner.top || s.top >= corner.bottom);
        return { overlap, searchTop: Math.round(s.top), cornerBottom: Math.round(corner.bottom), searchH: Math.round(s.height) };
    });
    console.log('   ', JSON.stringify(listVsCorner));
    ok(listVsCorner && !listVsCorner.overlap, 'the conversation list search row clears the corner icon cluster');
    ok(listVsCorner && listVsCorner.searchTop >= listVsCorner.cornerBottom, 'the chat column starts below the title-bar band (search row below the icons)');
    // Five rows visible, then the list scrolls (the owner's spec).
    const windowRows = await page.evaluate(() => {
        const list = document.querySelector('.code-ide-chats-list');
        if (!list) return null;
        const before = { client: list.clientHeight, overflowY: getComputedStyle(list).overflowY };
        list.innerHTML = Array.from({ length: 9 }, (_, i) => `<button class="code-ide-chat-row"><span class="code-ide-chat-title">row ${i}</span></button>`).join('');
        const after = { client: list.clientHeight, scroll: list.scrollHeight };
        list.innerHTML = '';
        return { ...before, ...after };
    });
    console.log('   ', JSON.stringify(windowRows));
    ok(windowRows && windowRows.overflowY === 'auto', 'the conversation list scrolls');
    ok(windowRows && windowRows.scroll > windowRows.client, 'nine conversations overflow the five-row window instead of growing the column');

    console.log('4c. chat resizing preserves Explorer/editor minimums; Copy chat hugs the right edge');
    // Copy chat needs messages in the real app. This probe uses the REAL title bar
    // and the SAME classes, so the stylesheet's alignment is measured without a
    // desktop bridge or fabricated conversation data.
    await page.evaluate(() => {
        const bar = document.querySelector('.code-chat-titlebar');
        const button = document.createElement('button');
        button.className = 'topbar-action code-copy-chat ide-harness-copy';
        button.textContent = 'Copy chat';
        bar?.appendChild(button);
    });
    const measureIdeColumns = () => page.evaluate(() => {
        const shell = document.querySelector('.code-shell');
        const sidebar = document.querySelector('.code-sidebar');
        const editor = document.querySelector('.code-ide-editor');
        const chat = document.querySelector('.code-chat-pane-wrapper');
        const copy = document.querySelector('.ide-harness-copy');
        const bar = document.querySelector('.code-chat-titlebar');
        const project = document.querySelector('.code-ide-project-selector');
        const corner = document.querySelector('.code-window-controls-right');
        const explorer = document.querySelector('.code-explorer');
        return {
            viewport: window.innerWidth,
            shellRight: shell.getBoundingClientRect().right,
            sidebar: sidebar.getBoundingClientRect().width,
            sidebarPosition: getComputedStyle(sidebar).position,
            editor: editor.getBoundingClientRect().width,
            chat: chat.getBoundingClientRect().width,
            copyGap: copy && bar ? Math.round(bar.getBoundingClientRect().right - copy.getBoundingClientRect().right) : null,
            projectFits: project && corner ? project.getBoundingClientRect().right <= corner.getBoundingClientRect().left + 1 : false,
            explorerTop: explorer ? explorer.getBoundingClientRect().top - shell.getBoundingClientRect().top : null,
        };
    });
    // Reproduce the report through the REAL pointer path: drag the chat's left edge
    // far beyond its legal maximum.
    const resizeBox = await page.locator('.code-ide-resize').boundingBox();
    await page.mouse.move(resizeBox.x + resizeBox.width / 2, resizeBox.y + 120);
    await page.mouse.down();
    await page.mouse.move(0, resizeBox.y + 120, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(350);
    const wideDrag = await measureIdeColumns();
    console.log('    1280 drag', JSON.stringify(wideDrag));
    ok(wideDrag.sidebar === 300, 'an oversized chat drag keeps the Explorer at 300px');
    ok(wideDrag.editor >= 400 && wideDrag.chat <= 580, 'the oversized chat drag leaves the editor its 400px allocation');
    ok(wideDrag.shellRight <= 1281, 'the IDE does not overflow the window');
    ok(wideDrag.copyGap === 12, 'Copy chat sits 12px from the chat title bar right edge');
    ok(wideDrag.projectFits && wideDrag.explorerTop === 36, 'the title-bar project selector fits and Explorer stays below the shared header');

    await page.setViewportSize({ width: 900, height: 820 });
    await page.waitForTimeout(400);
    const narrowDrag = await measureIdeColumns();
    console.log('    900 drag', JSON.stringify(narrowDrag));
    ok(narrowDrag.sidebarPosition === 'absolute' && narrowDrag.sidebar === 300, 'at 900px the open Explorer is a full-width overlay');
    ok(narrowDrag.editor >= 400 && narrowDrag.chat >= 360, 'at 900px neither editor nor chat is crushed');
    ok(narrowDrag.copyGap === 12 && narrowDrag.projectFits, 'Copy chat and the title-bar project selector stay aligned at 900px');

    await page.setViewportSize({ width: 720, height: 820 });
    await page.waitForTimeout(400);
    const minimumDrag = await measureIdeColumns();
    console.log('    720 drag', JSON.stringify(minimumDrag));
    ok(minimumDrag.editor === 360 && minimumDrag.chat === 360, 'the 720px window minimum keeps two 360px working tracks');
    ok(minimumDrag.shellRight <= 721 && minimumDrag.copyGap === 12 && minimumDrag.projectFits, 'the minimum window has no horizontal overflow, and Copy chat plus the project selector stay clear');
    await page.evaluate(() => document.querySelector('.ide-harness-copy')?.remove());

    // The queued-message strip is a direct pane child while the composer sits in
    // its padded wrapper. Measure the REAL stylesheet: the strip must never be
    // wider than the input it will be sent from.
    const queuedProbe = await page.evaluate(() => {
        const pane = document.querySelector('.code-chat-pane');
        const composer = document.querySelector('.code-chat-composer');
        if (!pane || !composer) return null;
        const queued = document.createElement('div');
        queued.className = 'code-queued';
        queued.style.height = '12px';
        pane.insertBefore(queued, pane.firstChild);
        const result = {
            queued: Math.round(queued.getBoundingClientRect().width),
            composer: Math.round(composer.getBoundingClientRect().width),
        };
        queued.remove();
        return result;
    });
    console.log('    queued vs composer', JSON.stringify(queuedProbe));
    ok(
        queuedProbe !== null && queuedProbe.queued <= queuedProbe.composer + 1,
        'the queued-message strip is no wider than the composer below it'
    );
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.waitForTimeout(350);
    await page.locator('.code-ide-resize').dblclick();
    await page.waitForTimeout(350);

    const editorTitleRows = () => page.evaluate(() => {
        const controls = document.querySelector('.window-controls').getBoundingClientRect();
        const strip = document.querySelector('.code-ide-tabstrip').getBoundingClientRect();
        const band = document.querySelector('.code-ide-titlebar-band').getBoundingClientRect();
        return {
            controlsBottom: controls.bottom,
            stripTop: strip.top,
            bandHeight: band.height,
            stripPadLeft: getComputedStyle(document.querySelector('.code-ide-tabstrip')).paddingLeft,
        };
    });
    const expandedTitleRows = await editorTitleRows();
    console.log('    expanded title rows', JSON.stringify(expandedTitleRows));
    ok(expandedTitleRows.bandHeight === 36 && expandedTitleRows.stripTop >= expandedTitleRows.controlsBottom, 'the expanded IDE puts tabs on the row below the title-bar controls');
    ok(expandedTitleRows.stripPadLeft === '0px', 'the expanded tab strip no longer uses a horizontal overlap workaround');

    console.log('5. the sidebar toggle hides the sidebar (and the editor expands)');
    const before = await rectOf('.code-ide-editor');
    await page.locator('.window-controls .win-btn').first().click();
    await page.waitForTimeout(500);
    const after = await rectOf('.code-ide-editor');
    ok(after.left < before.left, 'the editor moved left into the freed sidebar track');
    // 🔴 The reported overlap: closing the sidebar puts the editor at x=0. Tabs must
    // be BELOW the floating controls, not merely padded by a guessed cluster width.
    const collapsedTitleRows = await editorTitleRows();
    console.log('   ', JSON.stringify(collapsedTitleRows));
    ok(collapsedTitleRows.bandHeight === 36, 'the collapsed IDE keeps its dedicated 36px title-bar row');
    ok(collapsedTitleRows.stripTop >= collapsedTitleRows.controlsBottom, 'the collapsed-sidebar tabs are vertically below every title-bar control');
    ok(collapsedTitleRows.stripPadLeft === '0px', 'the collapsed tab strip has no obsolete left-corner reservation');
    ok(
        await page.evaluate(
            () =>
                getComputedStyle(document.querySelector('.code-shell')).getPropertyValue('--code-sidebar-w').trim() === '0px' &&
                getComputedStyle(document.querySelector('.code-sidebar')).opacity === '0',
        ),
        'the sidebar track collapsed to 0 and the sidebar is hidden',
    );
    await page.locator('.window-controls .win-btn').first().click();
    await page.waitForTimeout(500);

    console.log('6. the chat toggle hides the chat column (editor takes the rest)');
    const chatBtn = page.locator('.code-window-controls-right .code-chat-toggle[aria-label="Hide chat"]');
    await chatBtn.click();
    await page.waitForTimeout(500);
    const noChat = await rectOf('.code-ide-editor');
    ok(noChat.right >= 1279, 'the editor spans to the window edge with the chat hidden');
    ok((await page.locator('.code-chat-pane-wrapper--ide-hidden').count()) === 1, 'the chat wrapper is hidden, not unmounted');
    // The reported overlap: the floating corner cluster sat on top of the strip's
    // right-end buttons once the chat (which used to hold it) was gone.
    const strip = await page.evaluate(() => {
        const actions = document.querySelector('.code-ide-strip-actions');
        const kids = Array.from(actions.children).filter((el) => el.getBoundingClientRect().width > 0);
        const last = kids[kids.length - 1];
        return { lastRight: last ? last.getBoundingClientRect().right : 0 };
    });
    const cluster = await rectOf('.code-window-controls-right');
    ok(cluster.right <= 1280 && strip.lastRight <= cluster.left + 1, `the strip's last button clears the corner cluster (button ends ${Math.round(strip.lastRight)}, cluster starts ${Math.round(cluster.left)})`);
    // The Explorer's tree must actually scroll: long folders are otherwise
    // unreachable. The browser has no bridge, so plant a tall block in the tree
    // container and prove the container scrolls rather than clipping it.
    const scrollProbe = await page.evaluate(() => {
        const host = document.querySelector('.code-explorer-tree');
        if (!host) return null;
        const probe = document.createElement('div');
        probe.style.height = '3000px';
        host.appendChild(probe);
        const overflow = getComputedStyle(host).overflowY;
        host.scrollTop = 400;
        const scrolled = host.scrollTop;
        const reachable = host.scrollHeight > host.clientHeight;
        probe.remove();
        return { overflow, scrolled, reachable };
    });
    ok(scrollProbe && scrollProbe.overflow === 'auto', 'the Explorer tree container is scrollable');
    ok(scrollProbe && scrollProbe.reachable && scrollProbe.scrolled > 300, `the Explorer tree scrolls to reach long folders (scrolled ${scrollProbe && Math.round(scrollProbe.scrolled)}px)`);
    // Same overlap contract at a narrow window (the toolbar is a bigger share there).
    await page.setViewportSize({ width: 900, height: 832 });
    await page.waitForTimeout(500);
    const narrow = await page.evaluate(() => {
        const actions = document.querySelector('.code-ide-strip-actions');
        const kids = Array.from(actions.children).filter((el) => el.getBoundingClientRect().width > 0);
        const last = kids[kids.length - 1];
        const clusterEl = document.querySelector('.code-window-controls-right');
        return {
            lastRight: last ? last.getBoundingClientRect().right : 0,
            clusterLeft: clusterEl.getBoundingClientRect().left,
            clusterRight: clusterEl.getBoundingClientRect().right,
        };
    });
    ok(narrow.clusterRight <= 900 && narrow.lastRight <= narrow.clusterLeft + 1, `at 900px the strip still clears the corner cluster (button ends ${Math.round(narrow.lastRight)}, cluster starts ${Math.round(narrow.clusterLeft)})`);
    await shot('ide-no-chat-900');
    await page.setViewportSize({ width: 1280, height: 832 });
    await page.waitForTimeout(400);
    // Both columns hidden at once: a single-track rule from each class would fight
    // and restore the chat column. The combined rule must leave only the editor.
    await page.locator('.window-controls .win-btn').first().click(); // collapse the sidebar
    await page.waitForTimeout(450);
    const bothCols = await page.evaluate(() => getComputedStyle(document.querySelector('.code-shell')).gridTemplateColumns);
    ok(/^0px [\d.]+px 0px$/.test(bothCols), `sidebar + chat both hidden leaves only the editor (${bothCols})`);
    await page.locator('.window-controls .win-btn').first().click(); // restore the sidebar
    await page.waitForTimeout(450);
    await shot('ide-no-chat');
    await page.locator('.code-window-controls-right .code-chat-toggle[aria-label="Show chat"]').click();
    await page.waitForTimeout(400);

    console.log('7. switching back to Agent restores the chat-first grid');
    await page.locator('.code-layout-toggle-btn', { hasText: 'Agent' }).click();
    await page.waitForTimeout(800);
    ok((await page.locator('.code-shell--ide').count()) === 0, 'the IDE grid class is gone');
    ok((await page.locator('.code-layout-toggle-btn[aria-selected="true"]').textContent()) === 'Agent', 'Agent is selected again');
    ok(await page.evaluate(() => localStorage.getItem('chatoss.code.layoutMode.v1') === 'agent'), 'Agent persisted');
    const agentCols = await page.evaluate(() => getComputedStyle(document.querySelector('.code-shell')).gridTemplateColumns);
    console.log('   ', agentCols);
    ok(agentCols.split(' ').length === 4, 'the Agent view is back to its 4-column grid');
    ok((await page.locator('.code-ide-editor').count()) === 0, 'the IDE editor column unmounted');
    ok(await page.evaluate(() => document.querySelector('.code-window-controls-right').getBoundingClientRect().right >= 1269), 'the toolbar still hugs the right edge');
    // IDE → Agent must not pop the editor drawer open (the user never opened it).
    ok((await page.locator('.code-shell--right-open').count()) === 0, 'switching back to Agent did NOT auto-open the right drawer');
    ok((await page.locator('.code-work-area').count()) === 0, 'no editor drawer mounted after the switch');
    // Agent view keeps its chat-first sidebar: the pinned / projects lists are back.
    ok((await page.locator('.code-pinned, .code-projects').count()) >= 1, 'Agent view still renders its pinned / projects chat lists');

    console.log('8. Agent view keeps two direct actions and More');
    ok((await page.locator('.code-sidebar-actions .sidebar-menu-row').count()) === 3, 'Agent sidebar is New chat / Open folder / More');
    ok((await page.locator('.code-sidebar-more .sidebar-menu-row').innerText()).includes('More'), 'the third visible row is the More menu');
    await page.locator('.code-sidebar-more .sidebar-menu-row').click();
    await page.waitForTimeout(250);
    const moreText = await page.locator('.code-sidebar-more-menu').innerText();
    ok(moreText.includes('New folder') && moreText.includes('Worktrees') && moreText.includes('Search'), 'New folder + Worktrees + Search live inside the More menu');
    const rowTexts = await page.locator('.code-sidebar-actions > .sidebar-menu-row').allInnerTexts();
    ok(rowTexts.length === 2 && rowTexts[1] === 'Open folder' && !rowTexts.some((text) => /Worktrees|Search|New folder/.test(text)), 'only New chat and Open folder (no ellipsis) are direct rows');
    await page.keyboard.press('Escape');
    await page.locator('.code-workspace-blank').click({ position: { x: 5, y: 5 } }).catch(() => {});
    await page.waitForTimeout(200);

    console.log('9. built Monaco project diagnostics + Search/Replace fixture');
    await page.locator('.code-layout-toggle-btn', { hasText: 'IDE' }).click();
    await page.waitForTimeout(400);
    // Open the root through the existing browser fallback BEFORE installing the
    // desktop fixture. This keeps the app's boot path unchanged for all checks above.
    await page.evaluate(() => { window.prompt = () => '/repo'; });
    await page.locator('.code-ide-project-selector > button').click();
    await page.getByRole('menuitem', { name: 'Open folder…', exact: true }).click();
    await page.waitForTimeout(300);
    await page.evaluate(() => {
        const files = {
            '/repo/src/App.tsx': "import AppDock from './components/AppDock';\nconst cat = 'cat';\nexport default AppDock;\n",
            '/repo/src/Other.ts': 'export const cat = 1;\n',
            '/repo/src/Short.ts': 'export const short = 1;\n',
            '/repo/src/Long.ts': Array.from({ length: 1200 }, (_, index) => `export const line${index + 1} = ${index};`).join('\n'),
        };
        window.__fixtureFiles = files;
        window.__tscOutput = '';
        window.__tscCalls = 0;
        window.__replaceCalls = 0;
        window.__gitEntries = [
            { path: 'src/staged.ts', index: 'M', worktree: ' ', conflicted: false, untracked: false, originalPath: null },
            { path: 'src/edited.ts', index: ' ', worktree: 'M', conflicted: false, untracked: false, originalPath: null },
            { path: 'new-file.ts', index: '?', worktree: '?', conflicted: false, untracked: true, originalPath: null },
        ];
        window.__gitCalls = [];
        window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
        let callbackId = 0;
        window.__TAURI_INTERNALS__ = {
            metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
            transformCallback(fn, once) {
                const id = ++callbackId;
                window[`_${id}`] = (...args) => {
                    if (once) delete window[`_${id}`];
                    return fn?.(...args);
                };
                return id;
            },
            unregisterCallback(id) { delete window[`_${id}`]; },
            convertFileSrc(path) { return path; },
            async invoke(command, args = {}) {
                if (command === 'plugin:event|listen') return 1;
                if (command === 'list_directory') {
                    if (args.path === '/repo') return { root: '/repo', entries: [{ name: 'src', path: '/repo/src', isDirectory: true, children: null }] };
                    if (args.path === '/repo/src') return {
                        root: '/repo/src',
                        entries: [
                            { name: 'App.tsx', path: '/repo/src/App.tsx', isDirectory: false, children: null },
                            { name: 'Other.ts', path: '/repo/src/Other.ts', isDirectory: false, children: null },
                            { name: 'Short.ts', path: '/repo/src/Short.ts', isDirectory: false, children: null },
                            { name: 'Long.ts', path: '/repo/src/Long.ts', isDirectory: false, children: null },
                        ],
                    };
                    return { root: args.path ?? '/repo', entries: [] };
                }
                if (command === 'read_file' || command === 'read_file_in_project') return files[args.path] ?? '';
                if (command === 'write_file_in_project') {
                    files[args.path] = args.content;
                    return null;
                }
                if (command === 'exec_command') {
                    window.__tscCalls += 1;
                    window.__lastTscCommand = args.req;
                    return { stdout: window.__tscOutput, stderr: '', exit_code: window.__tscOutput ? 2 : 0, timed_out: false };
                }
                if (command === 'code_project_search') {
                    const req = args.req;
                    const matches = [];
                    for (const [path, content] of Object.entries(files)) {
                        content.split(/\r?\n/).forEach((line, lineIndex) => {
                            let start = 0;
                            while (req.query && start <= line.length) {
                                const index = line.indexOf(req.query, start);
                                if (index < 0) break;
                                matches.push({
                                    path,
                                    revision: String(content.length),
                                    lineNumber: lineIndex + 1,
                                    column: index + 1,
                                    endColumn: index + req.query.length + 1,
                                    line,
                                    matchedText: req.query,
                                });
                                start = index + Math.max(1, req.query.length);
                            }
                        });
                    }
                    return { matches, truncated: false, filesSearched: 2 };
                }
                if (command === 'code_project_replace') {
                    window.__replaceCalls += 1;
                    const req = args.req;
                    let replacements = 0;
                    let filesChanged = 0;
                    const skipped = [];
                    for (const target of req.files) {
                        const content = files[target.path];
                        if (String(content.length) !== target.revision) {
                            skipped.push({ path: target.path, reason: 'stale fixture revision' });
                            continue;
                        }
                        const parts = content.split(req.query);
                        const count = parts.length - 1;
                        if (count > 0) {
                            files[target.path] = parts.join(req.replacement);
                            replacements += count;
                            filesChanged += 1;
                        }
                    }
                    return { replacements, filesChanged, skipped };
                }
                if (command === 'git_graph') return [{
                    hash: '1234567890abcdef1234567890abcdef12345678',
                    shortHash: '1234567',
                    author: 'T. J. McCarty',
                    email: 'tj@example.com',
                    date: '2026-12-07T12:00:00Z',
                    subject: 'Polish Source Control',
                    refs: ['HEAD -> main', 'main', 'origin/main'],
                }];
                if (command === 'git_stage') {
                    window.__gitCalls.push({ command, paths: args.paths });
                    for (const entry of window.__gitEntries) {
                        if (!args.paths.includes(entry.path)) continue;
                        entry.index = entry.untracked ? 'A' : (entry.worktree === ' ' ? 'M' : entry.worktree);
                        entry.worktree = ' ';
                        entry.untracked = false;
                    }
                    return null;
                }
                if (command === 'git_commit') {
                    window.__gitCalls.push({ command, message: args.message });
                    window.__gitEntries = [];
                    return '[main 1234567] Source control fixture commit';
                }
                if (command === 'git_status') return { entries: window.__gitEntries, branch: 'main', isRepo: true };
                if (command === 'git_list_branches') return { current: 'main', detached: false, branches: ['main'] };
                if (command === 'git_branch') return 'main';
                return null;
            },
        };
    });

    const openFixtureFile = async (name) => {
        await page.keyboard.press('Meta+p');
        const input = page.getByRole('textbox', { name: 'Search files', exact: true });
        await input.fill(name);
        await page.waitForTimeout(250);
        await input.press('Enter');
        await page.waitForTimeout(700);
    };
    await page.getByRole('button', { name: 'Quick Open', exact: true }).click();
    await page.getByRole('textbox', { name: 'Search files', exact: true }).fill('App.tsx');
    await page.waitForTimeout(250);
    await page.getByRole('textbox', { name: 'Search files', exact: true }).press('Enter');
    await page.waitForTimeout(1400);
    ok((await page.locator('.code-ide-monaco .monaco-editor').count()) === 1, 'the real bundled Monaco editor opened src/App.tsx');
    ok(await page.evaluate(() => window.__tscCalls > 0 && window.__lastTscCommand?.cwd === '/repo' && window.__lastTscCommand?.timeout_ms === 30000), 'the built editor ran the bounded local project TypeScript check at the working root');
    ok((await page.locator('.code-ide-monaco .squiggly-error').count()) === 0, 'valid App.tsx imports have zero false error squiggles after the clean project check');

    console.log('9a. editor content and Agent notes keep one fixed left edge');
    await openFixtureFile('Short.ts');
    const shortCodeLeft = await page.locator('.code-ide-monaco .view-line').first().evaluate((element) => element.getBoundingClientRect().left);
    await openFixtureFile('Long.ts');
    const longCodeLeft = await page.locator('.code-ide-monaco .view-line').first().evaluate((element) => element.getBoundingClientRect().left);
    ok(Math.abs(shortCodeLeft - longCodeLeft) < 1, 'Monaco code starts at the same x for a short file and a 1,200-line file');

    const editorInset = await page.evaluate(() => {
        const editor = document.querySelector('.code-ide-editor');
        const notes = document.createElement('section');
        notes.className = 'code-agent-notes is-open';
        notes.innerHTML = '<div class="code-agent-notes-head"><span>Agent notes</span></div><div class="code-agent-notes-body"><span>Summary</span></div>';
        editor.appendChild(notes);
        const padding = (selector) => parseFloat(getComputedStyle(document.querySelector(selector)).paddingLeft);
        const result = {
            tab: padding('.code-ide-tab'),
            breadcrumb: padding('.code-ide-breadcrumbs'),
            notesHead: padding('.code-agent-notes-head'),
            notesBody: padding('.code-agent-notes-body'),
        };
        notes.remove();
        return result;
    });
    ok(Object.values(editorInset).every((value) => Math.abs(value - 12) < 0.1), 'tabs, breadcrumbs and both Agent-notes rows share the same fixed 12px inset');

    await openFixtureFile('Other.ts');
    await page.evaluate(() => {
        window.__tscOutput = "src/App.tsx(2,7): error TS2322: Type 'string' is not assignable to type 'number'.";
    });
    await openFixtureFile('App.tsx');
    await page.waitForTimeout(600);
    ok((await page.locator('.code-ide-monaco .squiggly-error').count()) > 0, 'a real project TypeScript error still renders as an error squiggle');

    await page.getByRole('tab', { name: 'Search project files', exact: true }).click();
    const projectSearch = page.getByRole('textbox', { name: 'Search project files', exact: true });
    await projectSearch.fill('cat');
    await page.waitForTimeout(700);
    ok((await page.locator('.code-ide-search-match').count()) === 3, 'project Search renders every fixture occurrence across two files');
    ok((await page.locator('.code-ide-search-file').count()) === 2, 'project Search groups matches by file');
    await page.getByRole('button', { name: 'Show replace', exact: true }).click();
    await page.getByRole('textbox', { name: 'Replace with', exact: true }).fill('dog');
    await page.getByRole('button', { name: 'Replace All', exact: true }).click();
    ok((await page.getByRole('button', { name: 'Confirm Replace All', exact: true }).count()) === 1, 'Replace All requires an explicit review confirmation');
    await page.getByRole('button', { name: 'Confirm Replace All', exact: true }).click();
    await page.waitForTimeout(700);
    ok((await page.locator('.code-ide-search-notice').innerText()).includes('Replaced 3 occurrences in 2 files'), 'reviewed Replace All reports the actual changed files and occurrences');
    ok(await page.evaluate(() => window.__replaceCalls === 1 && Object.values(window.__fixtureFiles).every((content) => !content.includes('cat'))), 'Replace All updated every previewed fixture occurrence exactly once');
    await page.getByRole('tab', { name: 'Explorer', exact: true }).click();
    await page.waitForTimeout(150);
    await page.keyboard.press('Meta+Shift+f');
    await page.waitForTimeout(250);
    ok(await projectSearch.inputValue() === 'cat', 'Search preserves its query when Explorer/Search selection changes');
    ok((await page.locator('.code-ide-search-host:not(.is-hidden)').count()) === 1, 'Shift+Cmd+F opens project Search in IDE view');

    console.log('10. VS Code-style Source Control works against the desktop fixture');
    await page.getByRole('tab', { name: 'Source Control', exact: true }).click();
    await page.waitForTimeout(600);
    const sourceMessage = page.getByRole('textbox', { name: 'Commit message', exact: true });
    ok((await sourceMessage.getAttribute('placeholder'))?.includes('Enter to commit on "main"'), 'the commit composer names its shortcut and branch');
    ok((await page.locator('.code-source-row').count()) === 3, 'staged, modified and untracked files render together in their proper groups');
    ok((await page.locator('.code-source-letter').allInnerTexts()).includes('U'), 'untracked files use the VS Code U badge inside Changes');
    ok((await page.locator('.code-source-commit-subject').innerText()) === 'Polish Source Control', 'Graph renders real commit history');
    const refLabels = await page.locator('.code-source-commit-refs span').allInnerTexts();
    ok(refLabels.length === 2 && refLabels.filter((label) => label === 'main').length === 1 && refLabels.includes('origin/main'), 'Graph deduplicates HEAD/current-branch decorations');
    await shot('source-control-populated');

    const editedRow = page.locator('.code-source-row').filter({ hasText: 'edited.ts' });
    await editedRow.hover();
    await page.getByRole('button', { name: 'Stage Changes src/edited.ts', exact: true }).click();
    await page.waitForTimeout(450);
    ok(await page.evaluate(() => window.__gitCalls.some((call) => call.command === 'git_stage' && call.paths.includes('src/edited.ts'))), 'the row hover action stages exactly the selected file');
    await sourceMessage.fill('Source control fixture commit');
    await page.getByRole('button', { name: 'Commit options', exact: true }).click();
    ok((await page.getByRole('menuitem', { name: 'Commit Staged', exact: true }).count()) === 1 && (await page.getByRole('menuitem', { name: 'Commit All Changes', exact: true }).count()) === 1, 'the split Commit action offers staged and all-changes modes');
    await page.keyboard.press('Escape');
    await page.locator('.code-source-commit-btn').click();
    await page.waitForTimeout(500);
    ok(await page.evaluate(() => window.__gitCalls.some((call) => call.command === 'git_commit' && call.message === 'Source control fixture commit')), 'Commit sends the entered message through the native git command');
    ok((await page.locator('.code-source-notice').innerText()).includes('Source control fixture commit'), 'a successful commit reports git’s real summary');
    ok((await page.locator('.code-source-row').count()) === 0 && (await page.locator('.code-source-empty').innerText()).includes('No changes'), 'the working tree returns to its clean state after commit');

    ok(errors.length === 0, `no page errors (${errors.join(' | ') || 'none'})`);
    console.log(`\n${checks} checks passed`);
} finally {
    await browser.close();
    server.close();
}
