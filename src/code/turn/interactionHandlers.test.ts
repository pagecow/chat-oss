// Unit tests for the user-facing tool handlers (ask_question, request_agent_mode,
// propose_task, update_plan, end_conversation).
//
// Run: npx tsx src/code/turn/interactionHandlers.test.ts
//
// What these are really guarding: the dispatch chain's per-branch contract, which
// `tsc` cannot see. Every branch must push EXACTLY ONE tool result, must return
// 'endTurn' (not throw, not fall through) when it means to stop the turn, must
// restore 'running' after any pause, and must never pause at all when there is no
// user behind the conversation.

import {
    handleAskQuestion,
    END_CONVERSATION_LANE_RESULT,
    handleEndConversation,
    handleProposeTask,
    handleRequestAgentMode,
    handleUpdatePlan,
    type InteractionToolContext,
} from './interactionHandlers';
import { createAsserts, expectOneResult, makeContext, type FakeContextOptions } from './testContext';

const { assert, eq, includes, done } = createAsserts();

interface Spies {
    resets: number;
    proposals: {
        title: string;
        description: string;
        project: string | null;
        boardId: string | null;
        worktree: boolean;
    }[];
}

const build = (
    options: FakeContextOptions,
    extra: { recentProjects?: string[]; boards?: { id: string; name: string }[] } = {},
) => {
    const { ctx, rec } = makeContext(options);
    const spies: Spies = { resets: 0, proposals: [] };
    const full: InteractionToolContext = {
        ...ctx,
        scheduleConversationReset: () => {
            spies.resets += 1;
        },
        proposeTask: (title, description, project, boardId, worktree) => {
            spies.proposals.push({ title, description, project, boardId, worktree });
        },
        recentProjects: () => extra.recentProjects ?? [],
        boards: () => extra.boards ?? [],
    };
    return { ctx: full, rec, spies };
};

console.log('update_plan — paints the checklist, never a ⚙ line');
{
    const { ctx, rec } = build({
        toolName: 'update_plan',
        args: { explanation: 'Ship it', steps: [{ step: 'Write the test', status: 'completed' }] },
    });
    eq(handleUpdatePlan(ctx), 'next', 'continues the batch');
    expectOneResult(rec, 'update_plan', eq, 'update_plan');
    eq(rec.results[0]?.content, 'Plan updated.', 'reports success');
    eq(rec.patches.length, 1, 'one patch');
    eq(rec.patches[0]?.plan?.title, 'Ship it', 'title comes from the explanation');
    eq(rec.patches[0]?.plan?.steps[0]?.label, 'Write the test', 'step label');
    // parseUpdatePlan normalises the model's vocabulary onto the UI's statuses.
    eq(rec.patches[0]?.plan?.steps[0]?.status, 'done', 'step status is normalised');
    // 🔴 A plan is a live UI signal, not a transcript line — no annotation at all.
    eq(rec.acc, '', 'no ⚙ annotation');
}
{
    const { ctx, rec } = build({ toolName: 'update_plan', args: { steps: [] } });
    eq(handleUpdatePlan(ctx), 'next', 'an empty plan does not end the turn');
    expectOneResult(rec, 'update_plan', eq, 'empty update_plan');
    includes(rec.results[0]?.content ?? '', 'Error:', 'an empty steps array is an error result');
    eq(rec.patches.length, 0, 'nothing painted for a rejected plan');
}

console.log('end_conversation — the safety termination');
{
    const { ctx, rec, spies } = build({ toolName: 'end_conversation' });
    eq(handleEndConversation(ctx), 'endTurn', 'ends the turn');
    expectOneResult(rec, 'end_conversation', eq, 'end_conversation');
    eq(spies.resets, 1, 'schedules the conversation wipe exactly once');
    // The model's final message must be painted before the turn stops, or the
    // user never sees what it said before the conversation is deleted.
    assert(rec.flushes >= 1, 'flushes the streamed reply before ending');
}

console.log('end_conversation — never deletes a background lane (v1.34.1: a review lane vanished)');
{
    for (const lane of [{ prReviewParentId: 'parent-1' }, { orchestratorId: 'orch-1' }]) {
        const { ctx, rec, spies } = build({ toolName: 'end_conversation' });
        const conversation = { id: 'lane', title: 'Lane', projectRoot: null, messages: [], createdAt: 1, updatedAt: 1, ...lane };
        const laneCtx: InteractionToolContext = { ...ctx, conversation: () => conversation };
        const which = Object.keys(lane)[0];
        eq(handleEndConversation(laneCtx), 'endTurn', `${which}: the turn still ends`);
        eq(spies.resets, 0, `${which}: NOTHING is scheduled for deletion`);
        expectOneResult(rec, 'end_conversation', eq, `${which} end_conversation`);
        eq(rec.results[0]?.content, END_CONVERSATION_LANE_RESULT, `${which}: the model is told nothing was deleted`);
        assert(rec.flushes >= 1, `${which}: the report written before the call is painted`);
    }
    // The control: a chat with a person in it is still reset exactly as before.
    const { ctx, spies } = build({ toolName: 'end_conversation' });
    const userChat = { id: 'chat', title: 'Chat', projectRoot: null, messages: [], createdAt: 1, updatedAt: 1 };
    handleEndConversation({ ...ctx, conversation: () => userChat });
    eq(spies.resets, 1, 'control: a user chat still gets the safety reset');
}

console.log('ask_question — the workspace-directory auto-answer');
{
    const { ctx, rec } = build({
        toolName: 'ask_question',
        args: { question: 'Which directory should I work in?' },
        projectRoot: '/repo/app',
    });
    eq(await handleAskQuestion(ctx), 'next', 'never pauses for a question the prompt answers');
    eq(rec.asks.length, 0, 'the user is not interrupted');
    expectOneResult(rec, 'ask_question', eq, 'workspace auto-answer');
    includes(rec.results[0]?.content ?? '', '/repo/app', 'the answer names the real Root');
    includes(rec.results[0]?.content ?? '', 'run_command cwd', 'Agent mode gets the shell wording');
    includes(rec.acc, '> **Note:**', 'the auto-answer is visible in the transcript');
}
{
    // 🔴 Read-only turns advertise no run_command, so the auto-answer must not
    // promise one — a model that checks its tool list and finds the promised tool
    // missing tells the user the app is broken.
    const { ctx, rec } = build({
        toolName: 'ask_question',
        args: { question: 'what is the project root?' },
        mode: 'plan',
        readOnly: true,
    });
    eq(await handleAskQuestion(ctx), 'next', 'auto-answers in read-only too');
    assert(!(rec.results[0]?.content ?? '').includes('run_command'), 'no run_command promise in Plan mode');
    includes(rec.results[0]?.content ?? '', 'read-only tools', 'points at the read-only tools instead');
}
{
    // No project open → there is no Root to auto-answer with, so it must pause.
    const { ctx, rec } = build({
        toolName: 'ask_question',
        args: { question: 'Which directory should I work in?' },
        projectRoot: null,
        answers: ['/somewhere'],
    });
    eq(await handleAskQuestion(ctx), 'next', 'asks the user when there is no Root');
    eq(rec.asks.length, 1, 'the question reached the user');
}

console.log('ask_question — a sub-agent must never pause');
{
    const { ctx, rec } = build({
        toolName: 'ask_question',
        args: { question: 'Should I use tabs or spaces?' },
        conversation: { orchestratorId: 'orch-1' },
    });
    eq(await handleAskQuestion(ctx), 'next', 'continues instead of parking at awaiting');
    eq(rec.asks.length, 0, 'no pause — nobody is watching a sub-agent');
    expectOneResult(rec, 'ask_question', eq, 'sub-agent auto-answer');
    includes(rec.results[0]?.content ?? '', 'autonomous sub-agent', 'tells it to use its own judgment');
    includes(rec.acc, 'auto-answered', 'the transcript records that it was auto-answered');
}

console.log('ask_question — a real pause');
{
    const { ctx, rec } = build({
        toolName: 'ask_question',
        args: { question: 'Postgres or SQLite?', options: ['Postgres', 'SQLite'] },
        answers: ['SQLite'],
    });
    eq(await handleAskQuestion(ctx), 'next', 'resumes the turn with the answer');
    eq(rec.asks[0]?.question, 'Postgres or SQLite?', 'the question is asked verbatim');
    eq(JSON.stringify(rec.asks[0]?.options), '["Postgres","SQLite"]', 'the chips are offered');
    // 🔴 Every pause site must restore 'running' or the chat sticks at 'awaiting'.
    eq(rec.setRunningCalls, 1, "restores 'running' after the pause");
    expectOneResult(rec, 'ask_question', eq, 'answered question');
    eq(rec.results[0]?.content, 'SQLite', 'an option choice is passed through bare');
    includes(rec.acc, '> **Question:** Postgres or SQLite?', 'the Q&A is quoted into the transcript');
    includes(rec.acc, '> **You:** SQLite', 'including the answer');
    assert(
        rec.patches.some((p) => 'pendingQuestion' in p && p.pendingQuestion === undefined),
        'the amber card is cleared',
    );
}
{
    // Free text that matches no chip is a REDIRECT, not an answer — and it must
    // carry any context the user @-attached while the card was up.
    const { ctx, rec } = build({
        toolName: 'ask_question',
        args: { question: 'Postgres or SQLite?', options: ['Postgres', 'SQLite'] },
        answers: ['actually, fix the failing test first'],
        attachedContext: 'BOARD: Sprint 4',
    });
    eq(await handleAskQuestion(ctx), 'next', 'a redirect still continues the turn');
    const content = rec.results[0]?.content ?? '';
    includes(content, 'treat it as their next instruction', 'framed as a priority instruction');
    includes(content, 'actually, fix the failing test first', 'the words reach the model verbatim');
    includes(content, 'BOARD: Sprint 4', 'mid-turn attached context is re-injected');
}
{
    // Stop while the card is up: answer is null.
    const { ctx, rec } = build({
        toolName: 'ask_question',
        args: { question: 'Which one?' },
        answers: [null],
    });
    eq(await handleAskQuestion(ctx), 'endTurn', 'a Stop ends the turn');
    expectOneResult(rec, 'ask_question', eq, 'stopped question');
    includes(rec.results[0]?.content ?? '', 'the user stopped', 'the model is told why');
    assert(
        rec.patches.some((p) => 'pendingQuestion' in p && p.pendingQuestion === undefined),
        'the card is cleared even on Stop',
    );
}

console.log('request_agent_mode — the read-only escape hatch');
{
    const { ctx, rec } = build({
        toolName: 'request_agent_mode',
        args: { summary: 'add the missing index' },
        mode: 'plan',
        readOnly: true,
    });
    eq(handleRequestAgentMode(ctx), 'endTurn', 'the turn ends on the offer');
    expectOneResult(rec, 'request_agent_mode', eq, 'read-only request_agent_mode');
    includes(rec.acc, 'Plan mode is read-only', 'the banner names the mode');
    includes(rec.acc, 'add the missing index', 'and what it would do');
    eq(rec.patches[0]?.modeBlocked, 'plan', 'the one-click switch banner is set');
    // 🔴 An OFFER must not go through blockReadOnly: that flips actionBlocked,
    // which suppresses the Plan card — and a Plan turn that produced a real plan
    // still needs its "Approve & build" action.
    eq(rec.readOnlyBlocks.length, 0, 'does not use blockReadOnly');
}
{
    const { ctx, rec } = build({ toolName: 'request_agent_mode', args: {}, mode: 'ask', readOnly: true });
    eq(handleRequestAgentMode(ctx), 'endTurn', 'no summary still ends the turn');
    includes(rec.acc, 'Ask mode is read-only', 'Ask mode wording');
    assert(!rec.acc.includes('Switch to Agent mode and I’ll'), 'no dangling "and I’ll ." clause');
    eq(rec.patches[0]?.modeBlocked, 'ask', 'banner mode is ask');
}
{
    const { ctx, rec } = build({ toolName: 'request_agent_mode', args: { summary: 'x' }, mode: 'agent' });
    eq(handleRequestAgentMode(ctx), 'next', 'already in Agent mode: keep going');
    expectOneResult(rec, 'request_agent_mode', eq, 'agent-mode request_agent_mode');
    includes(rec.results[0]?.content ?? '', 'already in Agent mode', 'told to just do it');
    eq(rec.patches.length, 0, 'no banner in Agent mode');
}

console.log('propose_task — the Start chip belongs to the PROJECT, not the worktree');
{
    // 🔴 The regression this guards: the turn's working root is the WORKTREE
    // folder for an isolated chat, and that folder disappears on merge. A chip
    // stamped with it points at a dead path.
    const { ctx, spies } = build({
        toolName: 'propose_task',
        args: { title: 'Add tests', description: 'cover the parser' },
        projectRoot: '/repo/.chatoss/worktrees/wt-1',
        conversation: { projectRoot: '/repo', worktreePath: '/repo/.chatoss/worktrees/wt-1' },
    });
    eq(handleProposeTask(ctx), 'next', 'continues the batch');
    eq(spies.proposals[0]?.project, '/repo', 'the chip targets the main checkout');
    eq(spies.proposals[0]?.worktree, true, 'defaults to its own worktree');
}
{
    // No conversation record (a brand-new chat) → fall back to the working root.
    const { ctx, spies } = build({
        toolName: 'propose_task',
        args: { title: 'T', description: 'D' },
        projectRoot: '/fresh',
        conversation: null,
    });
    handleProposeTask(ctx);
    eq(spies.proposals[0]?.project, '/fresh', 'falls back to the run root');
}
{
    const { ctx, rec, spies } = build({ toolName: 'propose_task', args: {} });
    eq(handleProposeTask(ctx), 'next', 'a blank proposal does not end the turn');
    eq(spies.proposals.length, 0, 'nothing proposed');
    expectOneResult(rec, 'propose_task', eq, 'blank propose_task');
    includes(rec.results[0]?.content ?? '', 'Error:', 'reported as an error');
}
{
    const { ctx, spies } = build({
        toolName: 'propose_task',
        args: { description: 'a description that is definitely longer than sixty characters in total' },
    });
    handleProposeTask(ctx);
    // A description-only proposal titles the chip from the description.
    eq(spies.proposals[0]?.title, '', 'the empty title is passed through as given');
}
{
    const { ctx, spies } = build({
        toolName: 'propose_task',
        args: { title: 'T', description: 'D', worktree: false },
    });
    handleProposeTask(ctx);
    eq(spies.proposals[0]?.worktree, false, 'worktree:false opts out');
}
{
    const { ctx, rec, spies } = build(
        { toolName: 'propose_task', args: { title: 'T', description: 'D', board: 'sprint 4' } },
        { boards: [{ id: 'b1', name: 'Sprint 4' }] },
    );
    handleProposeTask(ctx);
    eq(spies.proposals[0]?.boardId, 'b1', 'board resolves by case-insensitive name');
    includes(rec.acc, 'with board “Sprint 4”', 'the annotation names the board');
}
{
    const { ctx, rec, spies } = build(
        { toolName: 'propose_task', args: { title: 'T', description: 'D', board: 'b1' } },
        { boards: [{ id: 'b1', name: 'Sprint 4' }] },
    );
    handleProposeTask(ctx);
    eq(spies.proposals[0]?.boardId, 'b1', 'board resolves by id');
    eq(rec.results.length, 1, 'one result');
}
{
    const { ctx, rec, spies } = build(
        { toolName: 'propose_task', args: { title: 'T', description: 'D', board: 'nope' } },
        { boards: [{ id: 'b1', name: 'Sprint 4' }] },
    );
    eq(handleProposeTask(ctx), 'next', 'an unknown board is recoverable');
    eq(spies.proposals.length, 0, 'nothing proposed with a bad board');
    includes(rec.results[0]?.content ?? '', '“Sprint 4”', 'the miss error lists what IS available');
}
{
    const { ctx, rec, spies } = build(
        { toolName: 'propose_task', args: { title: 'T', description: 'D', project: 'other' } },
        { recentProjects: ['/repo', '/other-repo'] },
    );
    handleProposeTask(ctx);
    eq(spies.proposals.length, 1, 'a named sibling project resolves');
    eq(spies.proposals[0]?.project, '/other-repo', 'against the recent-projects whitelist');
    eq(rec.results.length, 1, 'one result');
}
{
    const { ctx, rec, spies } = build(
        { toolName: 'propose_task', args: { title: 'T', description: 'D', project: '/etc/passwd' } },
        { recentProjects: ['/repo'] },
    );
    eq(handleProposeTask(ctx), 'next', 'an unresolvable project is recoverable');
    eq(spies.proposals.length, 0, 'never proposes against an arbitrary path');
    eq(rec.results.length, 1, 'still answers the call');
}

done('interactionHandlers');
