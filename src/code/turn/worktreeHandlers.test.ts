// Unit tests for merge_worktree / leave_worktree.
//
// Run: npx tsx src/code/turn/worktreeHandlers.test.ts
//
// The branch that most needs pinning is the conflict HANDOFF. On conflicts the
// merge does not complete: a Merge agent takes over in a new conversation and this
// chat KEEPS its worktree. If the handler reported that as success, the agent would
// tell the user its branch was merged when it wasn't, and would go on working in a
// directory it believes no longer exists. The success path has the opposite
// requirement — the worktree really is gone, so the turn must end rather than run
// its remaining tool calls against a deleted cwd.

import {
    handleWorktreeTool,
    type WorktreeOpResult,
    type WorktreeToolContext,
} from './worktreeHandlers';
import { createAsserts, expectOneResult, makeContext, type FakeContextOptions } from './testContext';

const { assert, eq, includes, done } = createAsserts();

interface Spies {
    merges: number;
    leaves: number;
    refreshes: number;
}

interface Wiring {
    result?: WorktreeOpResult;
    throws?: string;
}

const IN_WORKTREE = {
    worktreePath: '/repo/.chatoss/worktrees/wt-1',
    worktreeBranch: 'feature/x',
    worktreeBaseBranch: 'main',
};

const build = (options: FakeContextOptions, wiring: Wiring = {}) => {
    const { ctx, rec } = makeContext({ conversation: IN_WORKTREE, ...options });
    const spies: Spies = { merges: 0, leaves: 0, refreshes: 0 };
    const run = async (): Promise<WorktreeOpResult> => {
        if (wiring.throws) throw new Error(wiring.throws);
        return wiring.result ?? { ok: true };
    };
    const full: WorktreeToolContext = {
        ...ctx,
        mergeWorktree: async () => {
            spies.merges += 1;
            return run();
        },
        leaveWorktree: async () => {
            spies.leaves += 1;
            return run();
        },
        notifyGitChanged: () => {
            spies.refreshes += 1;
        },
    };
    return { ctx: full, rec, spies };
};

console.log('merge_worktree — the happy path ends the turn');
{
    const { ctx, rec, spies } = build({ toolName: 'merge_worktree' });
    // 🔴 The worktree cwd is gone after a successful merge — the remaining tool
    // calls in this batch would run against a deleted directory.
    eq(await handleWorktreeTool(ctx), 'endTurn', 'a successful merge ends the turn');
    eq(spies.merges, 1, 'merged once');
    eq(spies.leaves, 0, 'did not confuse merge with leave');
    expectOneResult(rec, 'merge_worktree', eq, 'merge');
    const content = rec.results[0]?.content ?? '';
    includes(content, 'Merged feature/x into main', 'names both branches');
    includes(content, "next turn's Root IS main", 'tells the agent where it now is');
    includes(rec.acc, 'merged & left worktree', 'annotated');
    eq(spies.refreshes, 1, 'the pickers and trees are refreshed');
    assert(
        rec.patches.some((p) => 'runningTool' in p && p.runningTool === undefined),
        'the spinner is cleared',
    );
}

console.log('merge_worktree — the conflict handoff is NOT a success');
{
    const { ctx, rec } = build(
        { toolName: 'merge_worktree' },
        { result: { ok: true, handoff: true, stashNote: ' Uncommitted work was stashed.' } },
    );
    eq(await handleWorktreeTool(ctx), 'endTurn', 'stops so the Merge agent can finish');
    const content = rec.results[0]?.content ?? '';
    includes(content, 'hit conflicts', 'the agent is told the merge did not complete');
    includes(content, 'worktree was kept intact', 'and that nothing was lost');
    includes(content, 'Uncommitted work was stashed.', 'the stash note is passed on');
    includes(content, 'Tell the user', 'with an instruction to surface it');
    // The critical negative: it must NOT read as a completed merge.
    assert(!content.includes('Merged feature/x into main'), 'never claims the merge succeeded');
    assert(!content.includes("next turn's Root IS"), 'never claims it moved to the parent branch');
    includes(rec.acc, 'conflicts → Merge agent', 'annotated as a handoff');
}

console.log('leave_worktree — keeps the branch');
{
    const { ctx, rec, spies } = build({ toolName: 'leave_worktree' });
    eq(await handleWorktreeTool(ctx), 'endTurn', 'also ends the turn — the cwd is gone either way');
    eq(spies.leaves, 1, 'left once');
    eq(spies.merges, 0, 'nothing was merged');
    const content = rec.results[0]?.content ?? '';
    includes(content, 'branch (feature/x) was kept', 'the work is preserved');
    includes(content, 'Resume the worktree later', 'and the user is told how to get back');
    includes(rec.acc, 'left worktree', 'annotated');
}
{
    // A handoff flag on leave_worktree is meaningless and must not be honoured.
    const { ctx, rec } = build({ toolName: 'leave_worktree' }, { result: { ok: true, handoff: true } });
    await handleWorktreeTool(ctx);
    assert(!(rec.results[0]?.content ?? '').includes('Merge agent'), 'leave never reports a merge handoff');
}

console.log('not in a worktree — nothing to do');
{
    const { ctx, rec, spies } = build({ toolName: 'merge_worktree', conversation: {} });
    eq(await handleWorktreeTool(ctx), 'next', 'recoverable, not a turn-ender');
    eq(spies.merges, 0, 'nothing merged');
    // The refresh only fires around a real operation — nothing moved here.
    eq(spies.refreshes, 0, 'no spurious git refresh');
    includes(rec.results[0]?.content ?? '', 'nothing to merge', 'says so plainly');
    includes(rec.results[0]?.content ?? '', 'already on the parent branch', 'and where it already is');
}
{
    const { ctx, rec } = build({ toolName: 'leave_worktree', conversation: {} });
    eq(await handleWorktreeTool(ctx), 'next', 'recoverable');
    includes(rec.results[0]?.content ?? '', 'already in the main checkout', 'leave has its own wording');
}

console.log('read-only backstop');
{
    const { ctx, rec, spies } = build({ toolName: 'merge_worktree', mode: 'plan', readOnly: true });
    eq(await handleWorktreeTool(ctx), 'endTurn', 'a read-only turn stops');
    eq(spies.merges, 0, 'nothing merged');
    eq(rec.readOnlyBlocks[0], 'merge the worktree', 'the banner offers the right action');
    expectOneResult(rec, 'merge_worktree', eq, 'read-only merge');
    includes(rec.results[0]?.content ?? '', 'was not run', 'the model is told it did not happen');
}
{
    const { ctx, rec } = build({ toolName: 'leave_worktree', mode: 'ask', readOnly: true });
    await handleWorktreeTool(ctx);
    eq(rec.readOnlyBlocks[0], 'leave the worktree', 'leave has its own banner clause');
}

console.log('failures stay recoverable, and always refresh git state');
{
    const { ctx, rec, spies } = build(
        { toolName: 'merge_worktree' },
        { result: { ok: false, error: 'branch has uncommitted changes' } },
    );
    eq(await handleWorktreeTool(ctx), 'next', 'a failed merge does not end the turn');
    includes(rec.results[0]?.content ?? '', 'branch has uncommitted changes', 'the real reason reaches the model');
    includes(rec.acc, 'failed: branch has uncommitted changes', 'and the transcript');
    // A partial merge can still have moved HEAD, so the refresh is unconditional.
    eq(spies.refreshes, 1, 'git state is refreshed even on failure');
}
{
    const { ctx, rec } = build({ toolName: 'merge_worktree' }, { result: { ok: false } });
    await handleWorktreeTool(ctx);
    includes(rec.results[0]?.content ?? '', 'Operation failed.', 'a missing error message still says something');
}
{
    const { ctx, rec, spies } = build({ toolName: 'merge_worktree' }, { throws: 'git exploded' });
    eq(await handleWorktreeTool(ctx), 'next', 'a thrown error is recoverable');
    expectOneResult(rec, 'merge_worktree', eq, 'thrown merge');
    includes(rec.results[0]?.content ?? '', 'git exploded', 'the message reaches the model');
    eq(spies.refreshes, 1, 'and git state is still refreshed');
    // 🔴 The spinner must clear on the throw path too.
    assert(
        rec.patches.some((p) => 'runningTool' in p && p.runningTool === undefined),
        'the spinner is cleared after a throw',
    );
}

done('worktreeHandlers');
