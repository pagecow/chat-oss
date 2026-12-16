// Run: npx tsx src/code/blankChat.test.ts
//
// Which conversations `newChat` may reuse (and re-bind to another project).
// The owner-reported bug this guards: with a parallel PR Review running (its
// visible parent has ZERO messages by design), starting a chat in another
// project re-bound the review parent to that project — the review conversation
// "moved" into the new project's sidebar instead of a new chat starting, while
// its lanes stayed on the old project root.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isReusableBlankChat } from './blankChat';
import type { CodeConversation } from './types';

let n = 0;
const ok = (condition: unknown, message: string): void => {
    assert.ok(condition, message);
    n += 1;
};

const conversation = (patch: Partial<CodeConversation>): CodeConversation => ({
    id: 'c1',
    title: 'Chat',
    projectRoot: '/projects/a',
    mode: 'agent',
    model: 'm',
    messages: [],
    createdAt: 1,
    updatedAt: 1,
    ...patch,
});

// The one case that MUST reuse: a plain, loaded, empty chat.
ok(isReusableBlankChat(conversation({})), 'a plain loaded empty chat is reusable');

// PR Review parent — empty by design until the user posts, but owns the review.
const batch = {
    url: 'https://github.com/o/r/pull/1',
    label: 'o/r#1',
    startedAt: 1,
    agents: [{ conversationId: 'lane-1', model: 'model/a' }],
};
ok(
    !isReusableBlankChat(conversation({ mode: 'pr-review', prReviewBatch: batch })),
    'a PR Review parent is NOT reusable even though it has zero messages',
);
ok(
    !isReusableBlankChat(conversation({ mode: 'pr-review', prReviewBatch: batch, prReviewFollowUps: [batch] })),
    'a PR Review parent with follow-up rounds is NOT reusable',
);
ok(
    !isReusableBlankChat(conversation({ mode: 'pr-review', prReviewFollowUps: [batch] })),
    'follow-up round state alone also blocks reuse',
);
ok(
    !isReusableBlankChat(conversation({ mode: 'pr-review', prReviewParentId: 'parent' })),
    'a PR Review lane is NOT reusable',
);
ok(
    !isReusableBlankChat(conversation({ orchestratorId: 'orch' })),
    'an Orchestrate sub-agent is NOT reusable',
);

// The existing stub invariant: an unloaded stub is never "empty".
ok(
    !isReusableBlankChat(conversation({ messagesLoaded: false, messageCount: 0 })),
    'a lazy-loaded stub is NOT reusable (messagesLoaded false)',
);

// A chat that has messages is never reusable, regardless of feature state.
ok(
    !isReusableBlankChat(
        conversation({ messages: [{ id: 'm1', role: 'user', content: 'hi', timestamp: 1 }] }),
    ),
    'a chat with messages is NOT reusable',
);
ok(!isReusableBlankChat(null), 'null is not reusable');
ok(!isReusableBlankChat(undefined), 'undefined is not reusable');

// Wiring: `newChat` must use the predicate instead of a raw messages.length check.
const here = dirname(fileURLToPath(import.meta.url));
const engine = readFileSync(join(here, 'useChat.ts'), 'utf8').replace(/\r\n/g, '\n');
const newChatSource = engine.slice(engine.indexOf('const newChat = useCallback('));
const newChatGuard = newChatSource.slice(0, newChatSource.indexOf('const conversation = { ...createConversation(projectRoot)'));
ok(/isReusableBlankChat\(activeConversation\)/.test(newChatGuard), 'newChat guards reuse with isReusableBlankChat(activeConversation)');
ok(
    !/activeConversation\.messages\.length === 0/.test(newChatGuard),
    'newChat no longer reuses on a raw messages.length === 0 check',
);
ok(/from '\.\/blankChat'/.test(engine), 'useChat imports the blank-chat predicate');

console.log(`\nblankChat.test.ts: ${n} checks passed`);
