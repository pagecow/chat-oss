// 🔴 KANBAN'S MIGRATION ONTO THE SHARED ENGINE — the data + prompt guards.
//
// Run: npx tsx src/kanban/kanbanMigration.test.ts
//
// Kanban is the surface where the read migration has real content to lose:
// unlike Connect and Models, its conversations carry a field of their own
// (`boardId` — the project the chat belongs to). A chat that loses it is not
// merely mis-styled, it is orphaned out of its project in the sidebar.

import assert from 'node:assert/strict';
import { adoptKanbanConversation } from './kanbanStorage';
import { buildKanbanSystemContent, openKanbanTurn } from './kanbanSurface';
import { BOARD_PREAMBLE, BOARD_TOOLS_HINT, NO_BOARD_TOOLS_HINT } from '../lib/kanbanTools';
import { SAFETY_GUIDELINES } from '../lib/systemPrompt';
import { assembleCodeTools } from '../code/codeAgentTools';
import { HYBRID_PROJECT_TOOLS } from '../lib/kanbanTools';

let n = 0;
const ok = (cond: unknown, msg: string): void => {
    assert.ok(cond, msg);
    n += 1;
};
const eq = <T,>(actual: T, expected: T, msg: string): void => {
    assert.deepEqual(actual, expected, msg);
    n += 1;
};

const storedRow = {
    id: 'k-1',
    title: 'Ship the release',
    boardId: 'board-42',
    folderId: 'folder-7',
    pinned: true,
    messages: [{ id: 'a', role: 'user', content: 'add a card' }],
    model: 'qwen3:30b',
    think: true,
    thinkLevel: 'high',
    unread: false,
    messagesLoaded: true,
    messageCount: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_900_000,
    lastToolRunAt: 1_700_000_800_000,
    lastClickedAt: 1_700_000_500_000,
    compaction: { summary: 'earlier: planned the release', anchorMessageId: 'a', coveredThrough: 0 },
};

// ── 1. 🔴 boardId AND folderId SURVIVE ─────────────────────────────────────
{
    const widened = adoptKanbanConversation(storedRow) as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(storedRow)) {
        eq(widened[key], value, `🔴 the read migration DROPPED "${key}"`);
    }
    eq(widened.projectRoot, null, 'a Kanban chat is about a board, not a repo');
    // Stated separately because this is the one that orphans a chat.
    eq(widened.boardId, 'board-42', '🔴 boardId is what files a chat under its project');
    eq(widened.folderId, 'folder-7', 'folderId survives too');
}

// ── 2. 🔴 THE ROLLBACK GUARANTEE ───────────────────────────────────────────
{
    const savedByCodeEngine: Record<string, unknown> = {
        ...(adoptKanbanConversation(storedRow) as unknown as Record<string, unknown>),
        mode: 'agent',
        sessionTokensUsed: 7,
        attachedBoardIds: [],
    };
    const asReadByOldEngine = Object.fromEntries(
        Object.keys(storedRow).map((key) => [key, savedByCodeEngine[key]]),
    );
    eq(asReadByOldEngine, storedRow, '🔴 ROLLBACK BROKEN for Kanban chats');
}

// ── 3. The prompt: board snapshot vs no board ──────────────────────────────
{
    const withBoard = buildKanbanSystemContent({
        systemPrompt: 'You are ChatOSS.',
        context: '# Kanban board: Release\n- To Do',
        toolsEnabled: true,
        contextPreamble: '',
        webSearch: false,
        webBackground: false,
    });
    ok(withBoard.includes(BOARD_PREAMBLE), 'the board preamble is present when a board is open');
    ok(withBoard.includes(BOARD_TOOLS_HINT), 'so is the board tools hint');
    ok(withBoard.includes('# Kanban board: Release'), 'the snapshot itself is folded in');
    ok(!withBoard.includes(NO_BOARD_TOOLS_HINT), 'and NOT the no-board hint');
    ok(withBoard.includes(SAFETY_GUIDELINES), 'the safety guidelines are unconditional');

    const noBoard = buildKanbanSystemContent({
        systemPrompt: 'You are ChatOSS.',
        context: '',
        toolsEnabled: true,
        contextPreamble: '',
        webSearch: false,
        webBackground: false,
    });
    ok(noBoard.includes(NO_BOARD_TOOLS_HINT), 'no board open → the create/open hint');
    ok(!noBoard.includes(BOARD_PREAMBLE), 'and not the board preamble');

    for (const marker of [
        'You are a coding agent working directly in the user',
        'This is the project you are working in',
        'After making code changes, VERIFY they work',
    ]) {
        ok(!withBoard.includes(marker), `🔴 Kanban was handed the Code agent's prompt ("${marker}…")`);
    }
}

// ── 4. 🔴 KANBAN GETS THE PROJECT-LEVEL VERBS; NOBODY ELSE DOES ────────────
// Kanban IS the projects app. Code refuses create_project/delete_project — a
// coding chat has no business restructuring the user's boards — and that gate
// has to survive a surface being added, or golden rule #6 becomes advisory.
{
    const names = (surface: 'kanban' | 'code' | 'chat', boardAttached: boolean): Set<string> =>
        new Set(
            assembleCodeTools({
                surface,
                readOnly: false,
                kanbanEnabled: true,
                boardAttached,
                webSearch: false,
                isCloud: false,
                isOpenRouter: false,
            }).map((def) => def.function.name),
        );

    const kanbanNames = names('kanban', false);
    for (const tool of HYBRID_PROJECT_TOOLS) {
        ok(kanbanNames.has(tool), `🔴 the Kanban section must advertise "${tool}" — it IS the projects app`);
    }
    ok(kanbanNames.has('get_board'), 'and the board reads');
    ok(kanbanNames.has('add_card'), 'and the board CRUD, with no @-attachment needed');

    // Code, with a board attached: full CRUD but NEVER the project-level verbs.
    const codeNames = names('code', true);
    for (const tool of HYBRID_PROJECT_TOOLS) {
        ok(
            !codeNames.has(tool),
            `🔴 Code must NOT advertise "${tool}" — restructuring the user's boards is out of ` +
                'scope for a coding chat (golden rule #6).',
        );
    }
    ok(codeNames.has('add_card'), 'Code still gets board CRUD once a board is attached');

    // Chat, with no board attached: the read-only trio only.
    const chatNames = names('chat', false);
    ok(!chatNames.has('add_card'), 'Chat gets no board CRUD until a board is attached');
    for (const tool of HYBRID_PROJECT_TOOLS) {
        ok(!chatNames.has(tool), `Chat must not advertise "${tool}" either`);
    }
}

// ── 5. The verify pass reconciles against the ENGINE'S board ───────────────
// Kanban's tools ARE the engine's, so its executor never runs and `mutated` is
// always false — the engine ORs in its own boardMutated. What the surface owns
// is the claim regex and the reconciliation prompt.
{
    const turn = openKanbanTurn({ startedEmpty: false, fileChatInto: () => {}, openFreshChatIn: () => {} });
    eq(await turn.execute('add_card', '{}'), null, 'Kanban brings no tools of its own');
    eq(turn.mutated(), false, 'and therefore never reports its own mutation');
    ok(turn.makesClaims('I added a card to To Do.'), 'claim detection still fires');

    const board = '# Kanban board: Release\n- To Do\n  - [c1] 1. [ ] **Ship**';
    const prompt = turn.buildVerifyPrompt('that you added a card', { readBoard: () => board });
    ok(prompt !== null && prompt.includes(board), 'the verify prompt quotes the ENGINE\'s live board');
    eq(
        turn.buildVerifyPrompt('x', { readBoard: () => null }),
        null,
        '🔴 no live board → skip the pass. There is nothing to reconcile against, and inventing ' +
            'a comparison is exactly the dishonesty this pass exists to prevent.',
    );
    eq(
        turn.buildVerifyPrompt('x', { readBoard: () => 'Error: no board' }),
        null,
        'a non-board string is not a board either',
    );
    eq(turn.claimsFallback, 'that you changed the board', 'the fallback describes the board');
}

// ── 6. 🔴 A PROJECT CREATED MID-TURN FILES THE CHAT ────────────────────────
{
    const filed: string[] = [];
    const opened: string[] = [];
    const hooks = {
        fileChatInto: (id: string) => filed.push(id),
        openFreshChatIn: (id: string) => opened.push(id),
    };

    // A chat that began EMPTY existed only to create the project → move it in.
    openKanbanTurn({ startedEmpty: true, ...hooks }).finish?.({ createdBoardIds: ['b-new'] });
    eq(filed, ['b-new'], 'an empty chat is filed into the project it created');
    eq(opened, [], 'and no second chat is opened');

    // An ONGOING chat is left intact; a fresh chat opens in the new project.
    filed.length = 0;
    openKanbanTurn({ startedEmpty: false, ...hooks }).finish?.({ createdBoardIds: ['b-new'] });
    eq(filed, [], 'an ongoing chat is not moved out from under the user');
    eq(opened, ['b-new'], 'a fresh chat opens there instead');

    // The LAST project created wins (the model may have made several).
    opened.length = 0;
    openKanbanTurn({ startedEmpty: false, ...hooks }).finish?.({ createdBoardIds: ['b1', 'b2'] });
    eq(opened, ['b2'], 'the last project created is the one the chat lands in');

    // Nothing created → nothing happens.
    filed.length = 0;
    opened.length = 0;
    openKanbanTurn({ startedEmpty: true, ...hooks }).finish?.({ createdBoardIds: [] });
    eq([filed, opened], [[], []], 'no project created → the chat stays where it is');
}

console.log(
    `kanbanMigration: ${n} assertions passed — boardId survives the widening, the project-level ` +
        `verbs stay Kanban-only, and a project created mid-turn still files the chat.`,
);
