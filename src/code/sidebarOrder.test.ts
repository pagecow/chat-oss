// 🔴 THE ALPHABETICAL-SORT RULE.
//
// The owner reported: the Code sidebar's sort menu is set to "Alphabetical",
// but conversations render in a clearly non-alphabetical order (screenshot:
// "in Launch mode, while in 4 squ…" above "do the in progress task…" above
// "Launch Mode — Handoff Brief…"). The cause: the alpha branch sorted ONLY the
// project paths; every group's conversations were still ordered
// pinned-then-recency, so the menu said A→Z while the list rendered recency.
//
// The fixture below is the user's REAL data (titles, timestamps and pinned
// flags read from the live SQLite DB on 2026-09-08) — the three screenshot
// conversations plus the pinned chat that sits above them, a running chat and
// an unread chat to prove neither bypasses the comparator, and a second
// project to pin the project-path ordering.
//
// Run: npx tsx src/code/sidebarOrder.test.ts

import assert from 'node:assert/strict';
import { deriveSidebarOrder, type ProjectSort } from './sidebarOrder';
import type { CodeConversation } from './types';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.equal(actual, expected, msg);
    n += 1;
};

const CHAT_OSS = '/Users/example-user/Documents/chat-oss-projects/chat-oss';
const WEB_APP = '/Users/example-user/Documents/chat-oss-projects/chat-oss-web-app';

// The three conversations from the owner's screenshot, with their REAL
// lastClickedAt/createdAt values (the recency order they rendered in).
const IN_LAUNCH: CodeConversation = {
    id: 'in-launch',
    title: 'in Launch mode, while in 4 square view mode, ...',
    projectRoot: CHAT_OSS,
    lastClickedAt: 1788875178521,
    createdAt: 1788867572255,
    updatedAt: 1788867572255,
    messages: [],
    messagesLoaded: false,
    messageCount: 3,
};
const DO_TASK: CodeConversation = {
    id: 'do-task',
    title: 'do the in progress task. don’t make any code ...',
    projectRoot: CHAT_OSS,
    lastClickedAt: 1788374142913,
    createdAt: 1788365922004,
    updatedAt: 1788365922004,
    messages: [],
    messagesLoaded: false,
    messageCount: 2,
};
const HANDOFF: CodeConversation = {
    id: 'handoff',
    title: 'Launch Mode — Handoff Brief What Launch mode ...',
    projectRoot: CHAT_OSS,
    lastClickedAt: 1788304877093,
    createdAt: 1788293805395,
    updatedAt: 1788293805395,
    messages: [],
    messagesLoaded: false,
    messageCount: 4,
};
// The pinned chat that renders above them in the same group (real data).
const PINNED: CodeConversation = {
    id: 'pinned',
    title: 'look at all the in progress tasks. before doi...',
    projectRoot: CHAT_OSS,
    pinned: true,
    lastClickedAt: 1788551348805,
    createdAt: 1788295899693,
    updatedAt: 1788295899693,
    messages: [],
    messagesLoaded: false,
    messageCount: 5,
};
// A running chat and an unread chat — neither may bypass the alpha comparator.
const RUNNING: CodeConversation = {
    id: 'running',
    title: 'zebra running chat',
    projectRoot: CHAT_OSS,
    lastClickedAt: 1789999999999,
    createdAt: 1788000000000,
    updatedAt: 1788000000000,
    messages: [],
    messagesLoaded: false,
    messageCount: 1,
};
const UNREAD: CodeConversation = {
    id: 'unread',
    title: 'apple unread chat',
    projectRoot: CHAT_OSS,
    unread: true,
    lastClickedAt: 1789999999998,
    createdAt: 1788000000001,
    updatedAt: 1788000000001,
    messages: [],
    messagesLoaded: false,
    messageCount: 1,
};
// A second project so project-path ordering is exercised.
const WEB_CHAT: CodeConversation = {
    id: 'web-chat',
    title: 'fix the proxy',
    projectRoot: WEB_APP,
    lastClickedAt: 1789000000000,
    createdAt: 1788900000000,
    updatedAt: 1788900000000,
    messages: [],
    messagesLoaded: false,
    messageCount: 1,
};

const conversations = [IN_LAUNCH, DO_TASK, HANDOFF, PINNED, RUNNING, UNREAD, WEB_CHAT];
const runStatusById: Record<string, 'running' | 'awaiting'> = { running: 'running' };

const derive = (sort: ProjectSort, projectRoot: string | null = null) =>
    deriveSidebarOrder({ conversations, runStatusById, recentProjects: [], projectRoot, sort });

const titles = (list: CodeConversation[]): string[] => list.map((c) => c.title);

// ── 1. 🔴 ALPHA SORTS THE CONVERSATIONS, NOT JUST THE PROJECT PATHS ─────────
{
    const { groups } = derive('alpha');
    const chatOss = groups.find((g) => g.path === CHAT_OSS);
    ok(chatOss, 'the chat-oss group must exist');
    const order = titles(chatOss!.chats);
    // Pinned-first is a pinning feature, not a sort — it stays. Everything
    // after the pinned chat must be strictly A→Z by title.
    eq(order[0], PINNED.title, 'the pinned chat stays first in its group under alpha');
    const rest = order.slice(1);
    const expected = [...rest].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    eq(
        JSON.stringify(rest),
        JSON.stringify(expected),
        `alpha must sort the group's conversations A→Z — got ${JSON.stringify(rest)}, ` +
            `expected ${JSON.stringify(expected)}. This is the owner-reported bug: the menu says ` +
            'Alphabetical while the list renders recency.',
    );
    // The screenshot's exact three, in the order the owner expected.
    const idx = (t: string) => rest.indexOf(t);
    ok(
        idx(DO_TASK.title) < idx(IN_LAUNCH.title) && idx(IN_LAUNCH.title) < idx(HANDOFF.title),
        'the screenshot trio must render do → in Launch mode → Launch Mode — Handoff Brief',
    );
    // Running and unread chats sort by title like everything else.
    ok(
        idx(UNREAD.title) < idx(DO_TASK.title) && idx(RUNNING.title) > idx(HANDOFF.title),
        'running/unread chats must not bypass the alpha comparator',
    );
}

// ── 2. Project paths stay A→Z under alpha ───────────────────────────────────
{
    const { groups } = derive('alpha');
    const paths = groups.map((g) => g.path);
    const expected = [...paths].sort((a, b) =>
        a.split('/').pop()!.toLowerCase().localeCompare(b.split('/').pop()!.toLowerCase()),
    );
    eq(JSON.stringify(paths), JSON.stringify(expected), 'project paths must be A→Z by folder name under alpha');
}

// ── 3. The Pinned section and No-project list are alphabetical too ─────────
{
    const { pinnedChats } = derive('alpha');
    eq(
        JSON.stringify(titles(pinnedChats)),
        JSON.stringify([...titles(pinnedChats)].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))),
        'the Pinned section must be A→Z under alpha',
    );
    const noProj: CodeConversation = { ...DO_TASK, id: 'np1', projectRoot: null };
    const noProj2: CodeConversation = { ...IN_LAUNCH, id: 'np2', projectRoot: null };
    const { noProjectChats } = deriveSidebarOrder({
        conversations: [noProj, noProj2],
        runStatusById: {},
        recentProjects: [],
        projectRoot: null,
        sort: 'alpha',
    });
    eq(
        JSON.stringify(titles(noProjectChats)),
        JSON.stringify([...titles(noProjectChats)].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))),
        'the No-project list must be A→Z under alpha',
    );
}

// ── 4. 'recent' is UNCHANGED — the screenshot order is the recency order ────
{
    const { groups } = derive('recent');
    const chatOss = groups.find((g) => g.path === CHAT_OSS)!;
    const order = titles(chatOss.chats);
    eq(order[0], PINNED.title, 'pinned-first still holds under recent');
    const rest = order.slice(1);
    const idx = (t: string) => rest.indexOf(t);
    ok(
        idx(IN_LAUNCH.title) < idx(DO_TASK.title) && idx(DO_TASK.title) < idx(HANDOFF.title),
        'recent keeps the recency order (in Launch mode → do the task → Handoff Brief)',
    );
    // The open project pins to the top under recent.
    const { groups: withOpen } = derive('recent', WEB_APP);
    eq(withOpen[0].path, WEB_APP, 'the open project pins first under recent');
}

// ── 5. Parallel PR reviewers stay inside their parent workspace ────────────
{
    const parent: CodeConversation = {
        ...IN_LAUNCH,
        id: 'review-parent',
        title: 'Review o/r#1',
        messages: [],
        messagesLoaded: true,
        messageCount: 0,
        lastClickedAt: 1,
        prReviewBatch: {
            url: 'https://github.com/o/r/pull/1',
            label: 'o/r#1',
            startedAt: 1,
            agents: [{ conversationId: 'review-child', model: 'model/a' }],
        },
    };
    const child: CodeConversation = {
        ...DO_TASK,
        id: 'review-child',
        title: 'hidden reviewer',
        prReviewParentId: parent.id,
    };
    const other: CodeConversation = { ...DO_TASK, id: 'other', title: 'Other chat' };
    const running = deriveSidebarOrder({
        conversations: [parent, child, other],
        runStatusById: { 'review-child': 'running' },
        recentProjects: [],
        projectRoot: CHAT_OSS,
        sort: 'recent',
    });
    const visible = running.groups.find((group) => group.path === CHAT_OSS)?.chats.map((chat) => chat.id) ?? [];
    ok(visible.includes(parent.id), 'a review parent is listed even before its first follow-up message');
    ok(!visible.includes(child.id), 'a reviewer child never becomes a sidebar chat');
    eq(visible[0], other.id, 'a running reviewer never reorders its parent (recency is click-driven)');
    const settled = deriveSidebarOrder({
        conversations: [parent, child, other],
        runStatusById: {},
        recentProjects: [],
        projectRoot: CHAT_OSS,
        sort: 'recent',
    });
    eq(settled.groups.find((group) => group.path === CHAT_OSS)?.chats[0].id, other.id, 'settled reviewers no longer pin the parent as running');
}

console.log(`sidebarOrder: ${n} assertions passed.`);
