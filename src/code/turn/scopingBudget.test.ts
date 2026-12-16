// Run: npx tsx src/code/turn/scopingBudget.test.ts
//
// 🔴 THE SCOPING BUDGET — the tripwire for a task that mutates NOTHING.
//
// Orchestrate's and Launch's other two gates both judge MUTATION, on purpose:
// read-only investigation has to stay open, because naming the right files in a
// sub-agent's brief is the highest-value thing an orchestrator does. The cost is
// that a task with no mutation in it passes every gate, and the orchestrator can
// do the entire job on its own context without one call registering as a
// violation.
//
// It did. Asked in Launch mode to review a pull request, the orchestrator ran
// `gh pr view`, `gh pr diff`, ~12 read/search calls and `gh pr checks`, wrote the
// review itself, and spawned NOTHING — 16 tool calls, zero agents. Its own
// postmortem named the mechanism: "each tool call felt like the next bounded
// step; the sum was the complete review… there's no bright line between scoping
// to name files and doing the task. I crossed it incrementally and no tripwire
// fired."
//
// These are the tests for that tripwire. The prompt fix (both modes now say a
// read-only deliverable is still delegated) is the primary repair; this is the
// backstop for when the prompt is not enough, which is precisely the case that
// produced the incident.

import assert from 'node:assert/strict';
import { isScopingCall, scopingBudgetSpent, SCOPING_CALL_BUDGET } from './orchestratorGuard';

let pass = 0;
const eq = (actual: unknown, expected: unknown, msg: string) => {
    assert.equal(actual, expected, msg);
    pass += 1;
};

// ── What spends budget ───────────────────────────────────────────────────────

eq(isScopingCall('read_file', { path: 'src/a.ts' }), true, 'read_file is investigation');
eq(isScopingCall('search', { query: 'foo' }), true, 'search is investigation');
eq(isScopingCall('list_dir', { path: 'src' }), true, 'list_dir is investigation');
eq(isScopingCall('file_info', { path: 'src/a.ts' }), true, 'file_info is investigation');

// Kanban card 7's structural tools are investigation too — otherwise an
// orchestrator could dodge the whole budget by using these instead of
// search/list_dir, which is exactly the hole this gate exists to close.
eq(isScopingCall('repo_outline', { path: 'src' }), true, 'repo_outline is investigation');
eq(isScopingCall('find_files', { glob: '*.test.ts' }), true, 'find_files is investigation');
eq(isScopingCall('search_files', { query: 'foo' }), true, 'search_files is investigation');

// 🔴 The incident's own opening moves. `gh pr view` / `gh pr diff` / `gh pr checks`
// read nothing off disk, so nothing else in the system classified them as the
// orchestrator doing the task — they are exactly how a PR review begins.
eq(isScopingCall('run_command', { command: 'gh pr view 42 --json title,body' }), true, 'gh pr view spends budget');
eq(isScopingCall('run_command', { command: 'gh pr diff 42' }), true, 'gh pr diff spends budget');
eq(isScopingCall('run_command', { command: 'gh pr checks 42' }), true, 'gh pr checks spends budget');
eq(isScopingCall('run_command', { command: 'grep -rn foo src' }), true, 'a read-only grep spends budget');
eq(isScopingCall('run_command', { command: 'git log --oneline -5' }), true, 'reading git history spends budget');

// ── What does NOT ────────────────────────────────────────────────────────────

// 🔴 Reading the repo's own rules is not investigating the task — it is the
// thing every orchestrator should do FIRST, and charging for it would push
// models away from it.
eq(isScopingCall('agents_index', {}), false, 'agents_index is free');
eq(isScopingCall('read_agents_section', { section: 'Launch' }), false, 'read_agents_section is free');

// Delegating, planning, asking and board work are never the orchestrator doing
// an agent's job.
eq(isScopingCall('spawn_subagents', { tasks: [] }), false, 'spawning is not investigation');
eq(isScopingCall('spawn_terminal_agents', { agents: [] }), false, 'spawning terminals is not investigation');
eq(isScopingCall('ask_question', { question: 'which?' }), false, 'asking the user is not investigation');
eq(isScopingCall('update_plan', {}), false, 'planning is not investigation');
eq(isScopingCall('get_board', {}), false, 'reading the board is not investigation');
eq(isScopingCall('web_search', { query: 'x' }), false, 'the web is not this repo');

// A MUTATING command is the first-action gate's business. Double-charging it
// here would report the wrong reason for the refusal.
eq(isScopingCall('run_command', { command: 'git commit -m x' }), false, 'a mutating command is the other gate');
eq(isScopingCall('run_command', { command: 'npm install' }), false, 'an install is the other gate');
eq(isScopingCall('edit_file', { path: 'a.ts' }), false, 'an edit is the other gate');
eq(isScopingCall('run_command', { command: '   ' }), false, 'an empty command spends nothing');

// ── The budget itself ────────────────────────────────────────────────────────

eq(scopingBudgetSpent(0, false), false, 'a fresh turn has budget');
eq(scopingBudgetSpent(SCOPING_CALL_BUDGET - 1, false), false, 'the last call under the budget is allowed');
eq(scopingBudgetSpent(SCOPING_CALL_BUDGET, false), true, 'the budget cuts in exactly at the limit');
eq(scopingBudgetSpent(SCOPING_CALL_BUDGET + 5, false), true, 'and stays cut off past it');

// 🔴 OFF the moment anything has been delegated. After an agent is running,
// reading is how the orchestrator reviews the evidence it produced, and the
// pending-work gate is what governs that instead.
eq(scopingBudgetSpent(SCOPING_CALL_BUDGET, true), false, 'delegating lifts the budget');
eq(scopingBudgetSpent(999, true), false, 'and it stays lifted');

// The budget must leave room for a REAL scoping pass — read the rules, list a
// directory, a couple of searches, open the two or three files a task touches —
// while being far too small to carry out the 16-call review that caused this.
assert.ok(SCOPING_CALL_BUDGET >= 6, `the budget must not strangle genuine scoping (is ${SCOPING_CALL_BUDGET})`);
assert.ok(SCOPING_CALL_BUDGET < 16, `the budget must be smaller than the incident turn (is ${SCOPING_CALL_BUDGET})`);
pass += 2;

console.log(`scopingBudget.test.ts — ${pass} assertions passed ✓`);
