// 🎼 Regression test for the PROBE-REPLY ALLOWANCE in the Orchestrate turn loop.
//
// THE INCIDENT (2026-09-10, "you just stopped"): the orchestrator called
// check_subagent to answer the user's "is the sub-agent ok?" question. After
// the tool round, the end-of-round park saw a still-running sub-agent and
// ended the turn IMMEDIATELY — the model's reply to the probe results was
// never produced, so the user's question went unanswered and the turn looked
// like it just stopped.
//
// THE FIX: a round that only PROBED its sub-agents (check_subagent /
// list_subagents / view_subagent_conversation) gets ONE extra streaming round
// so the model can reply to the probe results; the NEXT round parks normally.
// The allowance is bounded (probeReplyGiven) so a model that keeps probing
// cannot loop the turn forever.
//
// WHAT THIS TEST PINS (asserted against the shipped useChat.ts source — the
// hook cannot be imported here: React + Tauri bridge):
//   (1) The three probe tools mark the round as a probe round.
//   (2) The park decision allows exactly ONE reply round after a probe round.
//
// Run: npx tsx src/code/turn/probeReply.test.ts

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAsserts } from './testContext';

const { assert, includes, done } = createAsserts();

console.log('the probe tools mark the round, and the park allows one reply round');
{
    const hook = readFileSync(join(process.cwd(), 'src/code/useChat.ts'), 'utf8');

    // (1) The three probe tools set probeRound = true in the dispatch chain.
    const checkAt = hook.indexOf('toolName === CHECK_SUBAGENT_NAME');
    assert(checkAt !== -1, 'check_subagent is still dispatched in useChat.ts');
    const checkArm = hook.slice(checkAt, checkAt + 220);
    includes(checkArm, 'probeRound = true;', 'check_subagent marks the round as a probe round');

    const listAt = hook.indexOf('toolName === LIST_SUBAGENTS_NAME');
    assert(listAt !== -1, 'list_subagents is still dispatched in useChat.ts');
    const listArm = hook.slice(listAt, listAt + 220);
    includes(listArm, 'probeRound = true;', 'list_subagents marks the round as a probe round');

    const viewAt = hook.indexOf('toolName === VIEW_SUBAGENT_CONVERSATION_NAME');
    assert(viewAt !== -1, 'view_subagent_conversation is still dispatched in useChat.ts');
    const viewArm = hook.slice(viewAt, viewAt + 220);
    includes(viewArm, 'probeRound = true;', 'view_subagent_conversation marks the round as a probe round');

    // (2) The park decision: one extra round after a probe round, then park.
    includes(hook, 'let probeReplyGiven = false;', 'the allowance is turn-scoped (reset every turn)');
    includes(hook, 'let probeRound = false;', 'the probe marker is round-scoped (reset every round)');
    includes(
        hook,
        'if (probeRound && !probeReplyGiven) {',
        'the park checks the probe marker against the allowance',
    );
    includes(hook, 'probeReplyGiven = true;', 'the allowance is consumed on the reply round (bounded — no probe loop)');
    // The park itself still follows the allowance — the wait is never lost.
    const parkAt = hook.indexOf('if (probeRound && !probeReplyGiven) {');
    const parkBlock = hook.slice(parkAt, parkAt + 400);
    includes(parkBlock, 'parkOnSubagents(pending);', 'the park still runs after the allowance is spent');
}

done('probeReply');
