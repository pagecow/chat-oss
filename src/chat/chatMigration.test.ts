// 🔴 THE CHAT SECTION'S MIGRATION — the data + prompt guards for the pure half.
//
// Run: npx tsx src/chat/chatMigration.test.ts
//
// The Chat section runs on the shared engine, mounted inline in App.tsx (there is
// no adapter hook — see chatSurface.ts's header for why). This file covers the
// pure half: the read migration and the system prompt.
//
// 🔴 THIS DOMAIN HOLDS THE USER'S GENERAL CHAT HISTORY — the largest and least
// reconstructible thing Card 6 touches. `folderId` and `pinned` are how the
// sidebar is organised, so they are asserted by name rather than left to the
// general "nothing was dropped" loop: a chat that loses either does not look
// broken, it looks like it was never filed.

import assert from 'node:assert/strict';
import { adoptChatConversation, CHAT_CONVERSATIONS_LS_KEY } from './chatStorage';
import { buildChatSystemContent, openChatTurn } from './chatSurface';
import { BOARD_TOOLS_HINT, NO_BOARD_TOOLS_HINT, TRUTHFUL_REPORTING_HINT } from '../lib/kanbanTools';
import { SAFETY_GUIDELINES } from '../lib/systemPrompt';
import { ASK_QUESTION_HINT } from '../lib/askQuestion';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

// The exact field set the user's REAL chat rows carry (read off the live
// content store while writing this), so the fixture cannot quietly diverge from
// what is actually stored.
const storedRow = {
    id: '1782818490326-b3da6b293a48c8',
    title: 'what date does your dataset go up to',
    folderId: 'folder-3',
    pinned: true,
    messages: [{ id: 'm1', role: 'user', content: 'hi' }],
    model: 'ornith:9b',
    think: false,
    thinkLevel: 'medium',
    unread: true,
    messageCount: 2,
    createdAt: 1_782_818_490_327,
    updatedAt: 1_782_820_482_245,
    lastToolRunAt: 1_782_820_400_000,
    lastClickedAt: 1_782_820_100_000,
    compaction: { summary: 'earlier', anchorMessageId: 'm1', coveredThrough: 0 },
};

// ── 1. The read migration is additive, and the sidebar fields survive ──────
{
    const widened = adoptChatConversation(storedRow) as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(storedRow)) {
        eq(widened[key], value, `🔴 the read migration DROPPED "${key}"`);
    }
    eq(widened.projectRoot, null, 'the Chat section is a general assistant with no repo');
    eq(widened.folderId, 'folder-3', '🔴 folderId is how a chat is filed in the sidebar');
    eq(widened.pinned, true, '🔴 pinned is how a chat stays at the top');
}

// ── 2. Idempotent, and the rollback guarantee ──────────────────────────────
{
    const once = adoptChatConversation(storedRow);
    eq(adoptChatConversation(once), once, 'adopting an already-migrated row must be idempotent');

    const savedByCodeEngine: Record<string, unknown> = {
        ...(once as unknown as Record<string, unknown>),
        mode: 'agent',
        sessionTokensUsed: 3,
        attachedBoardIds: [],
    };
    const asReadByOldEngine = Object.fromEntries(
        Object.keys(storedRow).map((key) => [key, savedByCodeEngine[key]]),
    );
    eq(asReadByOldEngine, storedRow, '🔴 ROLLBACK BROKEN for the main chat history');
}

eq(CHAT_CONVERSATIONS_LS_KEY, 'chatoss.conversations.v1', "the Chat section's localStorage key must not change");

// ── 3. 🔴 THE BOARD HINT FOLLOWS THE ATTACHMENT, BOTH WAYS ─────────────────
// The two hints describe DIFFERENT toolsets. Telling a model it can edit a board
// it was never given is how a ghost-tool round starts; telling it it cannot when
// it can wastes the attachment entirely.
{
    const base = {
        systemPrompt: 'You are ChatOSS.',
        toolsEnabled: true,
        contextPreamble: '',
        webSearch: false,
        webBackground: false,
    };
    const attached = buildChatSystemContent({ ...base, boardAttached: true });
    ok(attached.includes(BOARD_TOOLS_HINT), 'a board is attached → the full board hint');
    ok(!attached.includes(NO_BOARD_TOOLS_HINT), 'and not the no-board hint');

    const detached = buildChatSystemContent({ ...base, boardAttached: false });
    ok(detached.includes(NO_BOARD_TOOLS_HINT), 'no board → the no-board hint');
    ok(!detached.includes(BOARD_TOOLS_HINT), 'and not the full board hint');

    for (const prompt of [attached, detached]) {
        ok(prompt.includes(SAFETY_GUIDELINES), 'the safety guidelines are unconditional');
        ok(prompt.includes(TRUTHFUL_REPORTING_HINT), 'so is the truthful-reporting hint, when tools are on');
        ok(prompt.includes(ASK_QUESTION_HINT), 'ask_question is advertised, so its hint must be too');
    }

    const noTools = buildChatSystemContent({ ...base, toolsEnabled: false, boardAttached: true });
    ok(!noTools.includes(BOARD_TOOLS_HINT), 'no tools → no board hint, even with a board attached');
    ok(!noTools.includes(ASK_QUESTION_HINT), 'and no ask_question hint');
    ok(noTools.includes(SAFETY_GUIDELINES), 'but the safety guidelines still');

    // 🔴 Chat is a general assistant, not a repo agent.
    for (const marker of [
        'You are a coding agent working directly in the user',
        'This is the project you are working in',
        'After making code changes, VERIFY they work',
    ]) {
        ok(!attached.includes(marker), `🔴 Chat was handed the Code agent's prompt ("${marker}…")`);
    }
}

// ── 4. The verify pass reconciles against the ENGINE'S board ───────────────
{
    const turn = openChatTurn();
    eq(await turn.execute('add_card', '{}'), null, 'Chat brings no tools of its own');
    eq(turn.mutated(), false, 'so it never reports its own mutation — the engine ORs its own in');
    ok(turn.makesClaims('I moved that card to Done.'), 'claim detection fires');
    const board = '# Kanban board: Release\n- To Do';
    ok(
        turn.buildVerifyPrompt('that you moved a card', { readBoard: () => board })?.includes(board),
        'the verify prompt quotes the live board',
    );
    eq(
        turn.buildVerifyPrompt('x', { readBoard: () => null }),
        null,
        'no live board → skip the pass rather than invent a comparison',
    );
}

console.log(`chatMigration: ${n} assertions passed — the pure half is verified (adapter not yet wired).`);
