// Run: npx tsx src/code/IdeChatList.test.ts
//
// The IDE sidebar is the Explorer, so the chat column's conversation list
// (IdeChatList) is the only place a project's chats are listed. It must show a
// FIVE-ROW window that scrolls for the rest, filter as you type, and keep the
// ACTIVE conversation in view. This test pins the pure contract and the source
// rules that cannot be asserted without a DOM:
//   • 5 rows before scrolling (IDE_CHAT_LIST_ROWS === 5, and the CSS reads it)
//   • search matches a title OR (for a loaded chat) the transcript text, and an
//     unloaded SQLite stub never crashes the filter
//   • the row renders the SHARED ConversationStatusDot, so "3 bouncing dots"
//     (running) and the amber "waiting for your reply" dot mean the same as in
//     the Agent sidebar
//   • CodeSection feeds it the OPEN project's chats and the same status order
//     the sidebar uses (live turn → Launch/background → other window → unread)

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let passed = 0;
const check = (name: string, fn: () => void) => {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
};

const ROOT = process.cwd();
const list = readFileSync(join(ROOT, 'src/code/IdeChatList.tsx'), 'utf8');
const section = readFileSync(join(ROOT, 'src/code/CodeSection.tsx'), 'utf8');
const css = readFileSync(join(ROOT, 'src/code/ide.css'), 'utf8');

check('the list shows five rows before it scrolls', () => {
    assert.match(list, /export const IDE_CHAT_LIST_ROWS = 5;/, 'IDE_CHAT_LIST_ROWS must be 5');
    assert.match(list, /'--code-ide-chat-rows': IDE_CHAT_LIST_ROWS/, 'the row count must reach the stylesheet');
    assert.match(
        css,
        /max-height: calc\(var\(--code-ide-chat-rows, 5\) \* 25px \+ 2px\)/,
        'the list must be capped at the row count, not a fixed pixel height',
    );
    assert.match(css, /\.code-ide-chats-list[^]*?overflow-y: auto/, 'the list must scroll for the rows past five');
});

check('search filters by title and by transcript, tolerating unloaded stubs', () => {
    assert.match(list, /conversation\.title\.toLowerCase\(\)\.includes\(normalized\)/);
    assert.match(
        list,
        /if \(conversation\.messagesLoaded === false\) return false;/,
        'an unloaded chat has no messages in memory — the filter must not touch them',
    );
    assert.match(list, /conversation\.messages\.some\(\(message\) => message\.content\.toLowerCase\(\)\.includes\(normalized\)\)/);
    assert.match(list, /type="search"/, 'the search box is above the list');
    const searchAt = list.indexOf('code-ide-chats-search');
    const listAt = list.indexOf('code-ide-chats-list');
    assert.ok(searchAt > 0 && listAt > searchAt, 'the search sits ABOVE the list');
});

check('each row uses the shared status dot (bouncing dots / amber / green / idle)', () => {
    assert.match(list, /import ConversationStatusDot, \{ type ConversationStatus \} from '\.\.\/components\/ConversationStatusDot'/);
    assert.match(list, /<ConversationStatusDot status=\{statusOf\(conversation\)\} \/>/);
    // Exactly one dot per row — a second, private status implementation is how
    // the two surfaces drift apart.
    assert.equal(list.match(/conv-status/g)?.length ?? 0, 0, 'IdeChatList must not re-implement the dot');
});

check('the active conversation is scrolled into view', () => {
    assert.match(list, /querySelector<HTMLElement>\(`\[data-chat-id="\$\{activeId\}"\]`\)/);
    assert.match(list, /scrollIntoView\(\{ block: 'nearest' \}\)/);
    assert.match(list, /role="option"/, 'the rows form a listbox');
    assert.match(list, /aria-selected=\{active\}/);
});

check('CodeSection scopes the list to the OPEN project, in the sidebar order', () => {
    assert.match(section, /import IdeChatList from '\.\/IdeChatList'/);
    assert.match(section, /deriveSidebarOrder\(\{/);
    assert.match(
        section,
        /groups\.find\(\(group\) => group\.path === activeCode\.projectRoot\)\?\.chats \?\? \[\]/,
        'the list must be the open project’s conversations',
    );
    assert.match(section, /\{ideMode && \(\s*<IdeChatList/, 'it renders only in IDE view, above the chat pane');
    const at = section.indexOf('<IdeChatList');
    const paneAt = section.indexOf('<CodeChatPane', at);
    assert.ok(at > 0 && paneAt > at, 'the list must sit ABOVE the chat pane in the column');
});

check('opening a row follows its project (the Explorer re-roots)', () => {
    const at = section.indexOf('<IdeChatList');
    const body = section.slice(at, at + 900);
    assert.match(body, /activeEngine\.setActiveConversationId\(conversation\.id\)/);
    assert.match(body, /handleSwitchProject\(conversation\.projectRoot\)/);
});

check('the status order matches the Agent sidebar (live turn first, then the rest)', () => {
    const at = section.indexOf('const ideChatStatus = useCallback(');
    assert.ok(at > 0, 'ideChatStatus must exist');
    const body = section.slice(at, at + 900);
    const order = ['runStatusById', 'launchWorkingByConversation', 'backgroundWorkingByConversation', 'remoteRun', 'unread'];
    let cursor = -1;
    for (const step of order) {
        const next = body.indexOf(step);
        assert.ok(next > cursor, `status precedence must be ${order.join(' → ')} (broken at ${step})`);
        cursor = next;
    }
});

check('Conversations collapse persists, preserves active status, and supports keyboard navigation', () => {
    assert.match(list, /IDE_CHAT_LIST_COLLAPSED_KEY/);
    assert.match(list, /localStorage\.setItem\(IDE_CHAT_LIST_COLLAPSED_KEY, String\(next\)\)/);
    assert.match(list, /aria-expanded=\{!collapsed\}/);
    assert.match(list, /collapsed && activeConversation/);
    assert.match(list, /<ConversationStatusDot status=\{statusOf\(activeConversation\)\} \/>/);
    assert.match(list, /event\.key === 'ArrowDown' \|\| event\.key === 'ArrowUp'/);
    assert.match(list, /event\.key === 'Enter' && shown\[cursor\]/);
    assert.match(list, /event\.key === 'Escape'/);
    assert.match(list, /aria-activedescendant=/);
});

check('Conversations defaults closed while remembering an explicit expanded choice', () => {
    assert.match(list, /localStorage\.getItem\(IDE_CHAT_LIST_COLLAPSED_KEY\) !== 'false'/);
    assert.match(list, /catch \{\s*return true;\s*\}/, 'unavailable storage must still produce the default closed state');
});

check('New chat is a right-aligned Conversations action in both collapse states', () => {
    assert.match(list, /onNewChat: \(\) => void/);
    assert.match(list, /className="code-ide-chats-new"[^]*?onClick=\{onNewChat\}[^]*?aria-label="New chat"/);
    assert.match(section, /onNewChat=\{\(\) => activeEngine\.newChat\(\)\}/);
    assert.match(css, /\.code-ide-chats-new\s*\{[^}]*margin-left: auto/);
});

console.log(`\n${passed} checks passed`);
