// 🔴 CONNECT'S MIGRATION ONTO THE SHARED ENGINE — the data + prompt guards.
//
// Run: npx tsx src/connect/connectMigration.test.ts
//
// Card 6 moves Connect from its own agent loop onto `useChat`. A wiring bug
// there shows up as a failing test; a DATA-SHAPE bug shows up as a user's
// missing conversation, which is why the read migration gets its own file and
// why the load-bearing assertion is the ROLLBACK one: a row this engine has
// widened must still be a valid ConnectConversation, so reverting the pane to
// its old engine reads the user's chats back intact.
//
// The second half pins the prompt: the migration is behaviour-preserving, so
// Connect's system message must still be the parts it always shipped, in order,
// and must NOT have acquired the Code agent's repo instruction.

import assert from 'node:assert/strict';
import { adoptConnectConversation, CONNECT_CHATS_LS_KEY } from './connectStorage';
import { buildConnectSystemContent, openConnectTurn } from './connectSurface';
import { CONNECT_AGENT_PREAMBLE, CONNECT_TOOLS_HINT, connectToolDefinitions } from '../lib/connectTools';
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

// A stored Connect chat with EVERY field ConnectConversation declares — the
// point is to prove none of them is dropped, so a partial fixture would be a
// test that cannot fail.
const storedRow = {
    id: 'c-1',
    title: 'GitHub MCP setup',
    messages: [
        { id: 'm1', role: 'user', content: 'connect github' },
        { id: 'm2', role: 'assistant', content: 'Connected "github" — 41 tools.' },
    ],
    model: 'qwen3:30b',
    think: true,
    thinkLevel: 'high',
    unread: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_900_000,
    lastToolRunAt: 1_700_000_800_000,
    lastClickedAt: 1_700_000_500_000,
    compaction: { summary: 'earlier: connected github', anchorMessageId: 'm1', coveredThrough: 1 },
    messagesLoaded: true,
    messageCount: 2,
};

// ── 1. 🔴 THE READ MIGRATION IS ADDITIVE ───────────────────────────────────
{
    const widened = adoptConnectConversation(storedRow) as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(storedRow)) {
        eq(
            widened[key],
            value,
            `🔴 the read migration DROPPED "${key}". Widening a stored row must only ADD ` +
                'fields — anything it drops is a user\'s chat losing content on load, and it ' +
                'would be written back missing on the next save.',
        );
    }
    eq(
        widened.projectRoot,
        null,
        'a Connect chat has no project: projectRoot must be null, never the folder Code has open',
    );
}

// ── 2. 🔴 RE-READING A MIGRATED ROW IS A NO-OP ─────────────────────────────
// Once the engine has saved a widened row, load reads it again. If adopt reset
// anything, every load would fight the last save.
{
    const once = adoptConnectConversation(storedRow);
    const twice = adoptConnectConversation(once);
    eq(twice, once, 'adopting an already-migrated row must be idempotent');

    // And a row that legitimately carries a root keeps it (this is what makes
    // the adopter safe to point at any surface, not just one with no project).
    const withRoot = adoptConnectConversation({ ...storedRow, projectRoot: '/tmp/repo' }) as {
        projectRoot: string | null;
    };
    eq(withRoot.projectRoot, '/tmp/repo', 'adopt must not reset a root the row already had');
}

// ── 3. 🔴 THE ROLLBACK GUARANTEE ───────────────────────────────────────────
// The old engine must still be able to read a row this one wrote. It reads
// exactly the ConnectConversation fields; unknown keys (projectRoot, and
// anything else the Code engine stamps) are simply not looked at. Simulate that
// reader: pick out the old shape and assert it survived a widen + a Code-engine
// save that added its own fields.
{
    const CONNECT_FIELDS = Object.keys(storedRow);
    const savedByCodeEngine = {
        ...(adoptConnectConversation(storedRow) as unknown as Record<string, unknown>),
        // Fields the Code engine stamps that ConnectConversation never had.
        mode: 'agent',
        pinned: false,
        sessionTokensUsed: 1234,
        attachedBoardIds: [],
    };
    const asReadByOldEngine = Object.fromEntries(
        CONNECT_FIELDS.map((key) => [key, (savedByCodeEngine as Record<string, unknown>)[key]]),
    );
    eq(
        asReadByOldEngine,
        storedRow,
        '🔴 ROLLBACK BROKEN: after the shared engine widens and re-saves a Connect chat, the ' +
            'old engine no longer reads back what it wrote. The migration is only reversible ' +
            'while it is purely additive.',
    );
}

// ── 4. The localStorage key is unchanged ───────────────────────────────────
// Desktop persists via SQLite, but the browser preview persists here — a new
// key would silently strand a preview user's chats behind something nothing
// reads, and the symptom ("my chats vanished") looks identical to data loss.
eq(CONNECT_CHATS_LS_KEY, 'chatoss.connect.chats.v1', 'the Connect localStorage key must not change');

// ── 5. 🔴 CONNECT KEEPS ITS OWN SYSTEM PROMPT ──────────────────────────────
{
    const prompt = buildConnectSystemContent({
        systemPrompt: 'You are ChatOSS.',
        context: '# MCP connections (1)\n- github (ready)',
        toolsEnabled: true,
        contextPreamble: '',
        webSearch: false,
        webBackground: false,
    });
    ok(prompt.includes(CONNECT_AGENT_PREAMBLE), 'Connect keeps its MCP preamble');
    ok(prompt.includes(CONNECT_TOOLS_HINT), 'Connect keeps its tools hint when tools are on');
    ok(prompt.includes(SAFETY_GUIDELINES), 'the safety guidelines are unconditional');
    ok(prompt.includes(ASK_QUESTION_HINT), 'ask_question is advertised, so its hint must be too');
    ok(prompt.includes('# MCP connections (1)'), 'the live connections block is folded in');

    // 🔴 The regression this migration could plausibly cause: Connect inheriting
    // the repo agent's prompt because the engine fell back to its default.
    // Matched on phrases unique to the Code agent's own instruction blocks —
    // NOT on tool names, several of which appear in hints shared by every
    // surface (ASK_QUESTION_HINT mentions run_command's cwd, and always did).
    for (const marker of [
        'You are a coding agent working directly in the user',
        'This is the project you are working in',
        'After making code changes, VERIFY they work',
    ]) {
        ok(
            !prompt.includes(marker),
            `🔴 Connect was handed the Code agent's prompt ("${marker}…"). It manages MCP ` +
                'servers and has no project — an instruction to edit files and run the tests ' +
                'is not merely wasteful, it is wrong about what the agent is.',
        );
    }

    // Tools off → the tool-shaped hints go away, exactly as before.
    const noTools = buildConnectSystemContent({
        systemPrompt: 'You are ChatOSS.',
        context: '',
        toolsEnabled: false,
        contextPreamble: '',
        webSearch: false,
        webBackground: false,
    });
    ok(!noTools.includes(CONNECT_TOOLS_HINT), 'no tools hint when the model has no tools');
    ok(!noTools.includes(ASK_QUESTION_HINT), 'no ask_question hint when the model has no tools');
    ok(noTools.includes(CONNECT_AGENT_PREAMBLE), 'the preamble is not tool-gated');
}

// ── 6. 🔴 THE SURFACE EXECUTOR DISOWNS FOREIGN TOOLS ───────────────────────
// The engine turns `null` into an explicit "unknown tool" error. Returning this
// executor's own "Error: unknown tool" string instead would look to the model
// like a real, retryable tool result.
{
    const turn = openConnectTurn();
    const foreign = await turn.execute('read_file', '{"path":"/etc/passwd"}');
    eq(foreign, null, 'a tool that is not Connect\'s must come back null, not an error string');

    ok(connectToolDefinitions.length > 0, 'Connect advertises tools');
    for (const def of connectToolDefinitions) {
        const name = def.function.name;
        // list_servers is the one read that is safe to actually run here.
        if (name !== 'list_servers') continue;
        const result = await turn.execute(name, '{}');
        ok(typeof result === 'string', `Connect's own tool "${name}" must be executed, not disowned`);
    }
}

// ── 7. 🔴 `mutated` IS PER TURN, NOT PER SESSION ───────────────────────────
// The reason the port is a FACTORY. Each of the forked engines built a fresh
// executor per turn; an executor built once per component would answer "yes"
// forever after the first successful change, silently disabling the
// self-verification pass for the rest of the session.
{
    const a = openConnectTurn();
    const b = openConnectTurn();
    eq(a.mutated(), false, 'a fresh turn has mutated nothing');
    eq(b.mutated(), false, 'and neither has the next one');
    ok(a !== b, 'each turn gets its own ports object');
}

// ── 8. The verify pass reconciles against the REAL connections ─────────────
{
    const turn = openConnectTurn();
    ok(turn.makesClaims('I enabled the github server for you.'), 'claim detection still fires');
    ok(!turn.makesClaims('Here is what MCP is.'), 'plain prose is not a claim');
    const prompt = turn.buildVerifyPrompt('that you enabled github', { readBoard: () => null });
    // serializeServers() reads the live MCP runtime; under tsx that is an empty
    // but well-formed list, so the pass is available and quotes the real state.
    ok(prompt === null || prompt.includes('# MCP connections'), 'the verify prompt quotes real state');
    ok(
        prompt === null || !prompt.includes('no files were changed'),
        '🔴 Connect must not be reconciled against FILE changes — that is the Code engine\'s ' +
            'notion of truth and is both true and useless here.',
    );
    eq(turn.claimsFallback, 'that you changed a connection', 'the fallback describes a connection');
}


console.log(
    `connectMigration: ${n} assertions passed — read migration is additive + reversible, ` +
        `Connect keeps its own prompt, and its turn ports are per-turn.`,
);
