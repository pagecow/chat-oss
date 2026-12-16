// Unit tests for the outside-the-project tool families (web, agents_index, MCP,
// installed-app tools) and for Kanban tools inside a Code turn.
//
// Run: npx tsx src/code/turn/externalHandlers.test.ts
//
// Two things worth locking down here. The read-only split: web and agents_index
// are reads and must work in Plan/Ask, while MCP and app tools can mutate someone
// else's system and must not — and a regression in the advertised-tool list does
// not throw, it silently widens what the model may do, so this backstop is the
// thing that still refuses. And the 🔴 stuck-spinner shape: three of these
// branches were the 0.9.6 bug, where a throwing executor left "⚙ running…" painted
// on the message for the rest of the session.

import {
    handleAgentsTool,
    handleAppTool,
    handleMcpTool,
    handleWebTool,
    type ExternalToolContext,
} from './externalHandlers';
import { handleBoardTool, type BoardExecutor, type BoardToolContext, type PlannedBoard } from './boardHandler';
import { createAsserts, expectOneResult, makeContext, type FakeContextOptions } from './testContext';
import type { ToolCall } from '../../lib/ollama';

const { assert, eq, includes, done } = createAsserts();

interface ExternalWiring {
    web?: { result: string; note: string };
    agents?: string;
    mcp?: { result: string; note: string };
    app?: string;
    throws?: string;
}

interface ExternalSpies {
    calls: string[];
}

const buildExternal = (options: FakeContextOptions, wiring: ExternalWiring = {}) => {
    const { ctx, rec } = makeContext(options);
    const spies: ExternalSpies = { calls: [] };
    const guard = <T,>(kind: string, value: T) => async (): Promise<T> => {
        spies.calls.push(kind);
        if (wiring.throws) throw new Error(wiring.throws);
        return value;
    };
    const full: ExternalToolContext = {
        ...ctx,
        executeWebTool: guard('web', wiring.web ?? { result: 'search results', note: 'searched the web' }),
        executeAgentsTool: guard('agents', wiring.agents ?? 'Golden rules\nbranch first'),
        executeMcpTool: guard('mcp', wiring.mcp ?? { result: 'mcp payload', note: 'called the server' }),
        executeAppTool: guard('app', wiring.app ?? 'app payload'),
    };
    return { ctx: full, rec, spies };
};

console.log('web tools — read-only, so Plan/Ask may use them');
{
    const { ctx, rec, spies } = buildExternal({
        toolName: 'web_search',
        args: { query: 'tauri updater' },
        mode: 'plan',
        readOnly: true,
    });
    eq(await handleWebTool(ctx), 'next', 'works in read-only mode');
    eq(spies.calls[0], 'web', 'the executor ran');
    eq(rec.runningTools[0], 'web_search', 'behind the spinner');
    expectOneResult(rec, 'web_search', eq, 'web tool');
    includes(rec.results[0]?.content ?? '', 'search results', 'the payload reaches the model');
    includes(rec.acc, 'searched the web', "the executor's own note is the annotation");
}
{
    const { ctx, rec } = buildExternal({ toolName: 'web_fetch', args: { url: 'https://x.dev' } }, { throws: 'offline' });
    let threw = false;
    try {
        await handleWebTool(ctx);
    } catch {
        threw = true;
    }
    assert(threw, 'a throwing executor propagates to the turn’s outer catch');
    // 🔴 …but the spinner must already be gone, or it stays painted all session.
    assert(
        rec.patches.some((p) => 'runningTool' in p && p.runningTool === undefined),
        'the spinner is cleared on the throw path',
    );
}

console.log('agents_index — a section-scoped AGENTS.md read');
{
    const { ctx, rec } = buildExternal(
        { toolName: 'agents_index', args: {}, mode: 'ask', readOnly: true },
        { agents: 'Sections:\n- Golden rules\n- Build / run / verify' },
    );
    eq(await handleAgentsTool(ctx), 'next', 'works in read-only mode');
    includes(rec.results[0]?.content ?? '', 'Build / run / verify', 'the full index reaches the model');
    // The transcript gets a hint, not the section — the annotation is line one.
    includes(rec.acc, '⚙ `agents_index` — Sections:', 'annotated with the first line only');
    assert(!rec.acc.includes('Golden rules'), 'the rest of the result stays out of the transcript');
}
{
    const { ctx, rec } = buildExternal({ toolName: 'agents_index', args: {} }, { agents: 'x'.repeat(300) });
    await handleAgentsTool(ctx);
    assert(!rec.acc.includes('x'.repeat(81)), 'a long first line is clipped to 80 chars');
}

console.log('MCP tools — blocked in read-only, because they mutate other systems');
{
    const { ctx, rec, spies } = buildExternal({
        toolName: 'mcp__linear__create_issue',
        args: {},
        mode: 'plan',
        readOnly: true,
    });
    eq(await handleMcpTool(ctx), 'next', 'refused, but the turn continues');
    eq(spies.calls.length, 0, 'the external system is never touched');
    expectOneResult(rec, 'mcp__linear__create_issue', eq, 'read-only MCP');
    includes(rec.results[0]?.content ?? '', 'switch to Agent mode', 'the model is told the way out');
    // Nothing LOCAL changed, so this is not the switch-to-Agent banner case.
    eq(rec.readOnlyBlocks.length, 0, 'no read-only banner and no actionBlocked');
}
{
    const { ctx, rec, spies } = buildExternal({ toolName: 'mcp__linear__create_issue', args: {} });
    eq(await handleMcpTool(ctx), 'next', 'runs in Agent mode');
    eq(spies.calls[0], 'mcp', 'the server was called');
    eq(rec.runningTools[0], 'mcp__linear__create_issue', 'behind the spinner');
    includes(rec.acc, 'called the server', "the executor's note is the annotation");
}

console.log('installed-app tools — same rule as MCP');
{
    const { ctx, rec, spies } = buildExternal({ toolName: 'app__timer__start', args: {}, mode: 'ask', readOnly: true });
    eq(await handleAppTool(ctx), 'next', 'refused, turn continues');
    eq(spies.calls.length, 0, 'the app is never invoked');
    includes(rec.results[0]?.content ?? '', "installed app's tool", 'names what it refused');
    eq(rec.readOnlyBlocks.length, 0, 'no banner');
}
{
    const { ctx, rec, spies } = buildExternal({ toolName: 'app__timer__start', args: {} }, { app: 'started' });
    eq(await handleAppTool(ctx), 'next', 'runs in Agent mode');
    eq(spies.calls[0], 'app', 'the app tool ran');
    eq(rec.runningTools[0], 'app__timer__start', 'behind the spinner');
    includes(rec.results[0]?.content ?? '', 'started', 'the payload reaches the model');
    // An app's result shape is the app's business, so there is nothing to summarise.
    eq(rec.acc, '⚙ `app__timer__start`', 'a bare annotation with no detail');
}

// ── Kanban ───────────────────────────────────────────────────────────────────

interface BoardWiring {
    executor?: BoardExecutor | null;
    boardId?: string | null;
    result?: string;
    planned?: PlannedBoard;
    projectLevel?: string[];
    readOnlyTools?: string[];
}

const buildBoard = (options: FakeContextOptions, wiring: BoardWiring = {}) => {
    const { ctx, rec } = makeContext(options);
    const executed: ToolCall[] = [];
    let mutated = 0;
    const executor: BoardExecutor =
        wiring.executor === undefined
            ? {
                  execute: (call) => {
                      executed.push(call);
                      return wiring.result ?? 'Added card “Fix login”.';
                  },
                  planBoard: () => wiring.planned ?? { ok: true, steps: [] },
              }
            : (wiring.executor as BoardExecutor);
    const full: BoardToolContext = {
        ...ctx,
        boardExecutor: wiring.executor === null ? null : executor,
        boardId: wiring.boardId === undefined ? 'board-1' : wiring.boardId,
        isProjectLevelTool: (name) => (wiring.projectLevel ?? ['create_project']).includes(name),
        isReadOnlyBoardTool: (name) => (wiring.readOnlyTools ?? ['get_board']).includes(name),
        markBoardMutated: () => {
            mutated += 1;
        },
    };
    return { ctx: full, rec, executed, mutations: () => mutated };
};

console.log('Kanban in Code — the gates');
{
    const { ctx, rec, executed } = buildBoard({ toolName: 'create_project', args: {} });
    eq(handleBoardTool(ctx), 'next', 'recoverable');
    eq(executed.length, 0, 'nothing executed');
    includes(rec.results[0]?.content ?? '', 'not available in Code', 'project-level tools are out of scope');
    includes(rec.results[0]?.content ?? '', 'use propose_task instead', 'and it names the alternative');
}
{
    // 🔴 Code offers NO board tools until a board is @-attached — not even reads.
    const { ctx, rec, executed } = buildBoard({ toolName: 'get_board', args: {} }, { boardId: null });
    eq(handleBoardTool(ctx), 'next', 'recoverable');
    eq(executed.length, 0, 'nothing executed');
    includes(rec.results[0]?.content ?? '', '@-attach the board', 'tells the model how to get one');
}
{
    const { ctx, rec } = buildBoard({ toolName: 'add_card', args: {} }, { executor: null });
    eq(handleBoardTool(ctx), 'next', 'a missing executor refuses instead of crashing the turn');
    expectOneResult(rec, 'add_card', eq, 'no executor');
}
{
    const { ctx, rec, executed } = buildBoard({ toolName: 'add_card', args: {}, mode: 'plan', readOnly: true });
    // A board edit IS a real change the user asked for, so unlike the MCP refusal
    // this ends the turn and offers the one-click switch to Agent.
    eq(handleBoardTool(ctx), 'endTurn', 'a read-only board mutation ends the turn');
    eq(executed.length, 0, 'nothing executed');
    eq(rec.readOnlyBlocks.length, 1, 'the switch-to-Agent banner is shown');
    includes(rec.results[0]?.content ?? '', 'was not run', 'the model is told');
}
{
    const { ctx, rec, executed } = buildBoard(
        { toolName: 'get_board', args: {}, mode: 'plan', readOnly: true },
        { result: 'BOARD: Sprint 4\n- Fix login' },
    );
    eq(handleBoardTool(ctx), 'next', 'a read is still allowed in read-only');
    eq(executed.length, 1, 'the read ran');
    includes(rec.results[0]?.content ?? '', 'Fix login', 'the board reaches the model');
    // The serialised board is bulky — the transcript gets a hint instead.
    eq(rec.acc, '⚙ `get_board` — read the board', 'annotated as a read, not dumped');
}

console.log('Kanban in Code — mutation tracking feeds self-verification');
{
    // 🔴 The turn's self-verification is FILE-based, so a board-only edit has to
    // register or the model gets accused of claiming a change it never made.
    const { ctx, mutations } = buildBoard({ toolName: 'add_card', args: {} }, { result: 'Added card.' });
    handleBoardTool(ctx);
    eq(mutations(), 1, 'a successful board edit counts as a mutation');
}
{
    const { ctx, mutations } = buildBoard({ toolName: 'get_board', args: {} }, { result: 'BOARD: x' });
    handleBoardTool(ctx);
    eq(mutations(), 0, 'a read is not a mutation');
}
{
    const { ctx, mutations } = buildBoard({ toolName: 'add_card', args: {} }, { result: 'Error: no such column' });
    handleBoardTool(ctx);
    eq(mutations(), 0, 'a failed edit is not a mutation either');
}

console.log('plan_board — the bulk build');
{
    const call = { function: { name: 'x', arguments: {} } } as ToolCall;
    const { ctx, rec, executed, mutations } = buildBoard(
        { toolName: 'plan_board', args: {} },
        { planned: { ok: true, steps: [{ call }, { call }, { call }] }, result: 'ok' },
    );
    eq(handleBoardTool(ctx), 'next', 'continues');
    eq(executed.length, 3, 'every planned step is applied');
    eq(mutations(), 1, 'and the board counts as mutated');
    includes(rec.acc, 'applied 3 step(s)', 'annotated with the step count');
    expectOneResult(rec, 'plan_board', eq, 'plan_board');
}
{
    const { ctx, rec, executed, mutations } = buildBoard(
        { toolName: 'plan_board', args: {} },
        { planned: { ok: true, steps: [] } },
    );
    handleBoardTool(ctx);
    eq(executed.length, 0, 'an empty plan applies nothing');
    eq(mutations(), 0, 'and is not a mutation');
    includes(rec.results[0]?.content ?? '', 'Built the board.', 'still answers the call');
}
{
    const { ctx, rec, executed } = buildBoard(
        { toolName: 'plan_board', args: {} },
        { planned: { ok: false, error: 'Error: plan_board needs a "columns" array.' } },
    );
    eq(handleBoardTool(ctx), 'next', 'a rejected plan is recoverable');
    eq(executed.length, 0, 'nothing applied');
    includes(rec.results[0]?.content ?? '', 'needs a "columns" array', 'the real error reaches the model');
    includes(rec.acc, 'needs a "columns" array', 'and the transcript');
}

done('externalHandlers + boardHandler');
