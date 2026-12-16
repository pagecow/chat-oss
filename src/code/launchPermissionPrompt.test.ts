// Run: npx tsx src/code/launchPermissionPrompt.test.ts
//
// 🔴 WHO ANSWERS A TERMINAL AGENT'S REQUEST TO RUN A COMMAND. The Launch prompt
// used to say this with FIXED sentences that contradicted each other: ANSWERING
// AGENTS said "put it to the USER … approving on their behalf is not yours to
// do, and they have not turned it on", while a core rule from before the
// setting existed said "an agent asking for PERMISSION is a BUG … answer it
// once". So the orchestrator was told both to escalate AND to self-approve —
// and the first sentence was false for every user who HAD turned the setting
// on. The rule now follows Settings → Launch → "Auto-approve everything
// terminal agents ask", and each variant says exactly one thing.

import { buildCodeSystemContent } from './projectContext';
import {
    handleSpawnTerminalAgents,
    type LaunchToolContext,
    type TerminalSpawnOutcome,
} from './turn/launchHandlers';
import { createAsserts, makeContext } from './turn/testContext';
import { SPAWN_TERMINAL_AGENT_TOOL } from '../lib/launchTools';

const { assert, includes, done } = createAsserts();

const launchPrompt = (autoApproveAll: boolean) =>
    buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', {
        mode: 'launch',
        launchAutoApproveAll: autoApproveAll,
    });

console.log('\nthe prompt follows the setting');
{
    const ask = launchPrompt(false);
    includes(ask, 'A PERMISSION REQUEST IS THE USER\'S CALL', 'OFF: command approvals go to the user');
    includes(ask, 'has NOT turned on', 'OFF: says the setting is off — which is true here');
    assert(!/answer it once/i.test(ask), 'OFF: never tells the orchestrator to self-approve');
    assert(!ask.includes('COMMAND APPROVALS ARE ALREADY DECIDED'), 'OFF: carries no auto-approve text');

    const auto = launchPrompt(true);
    includes(auto, 'COMMAND APPROVALS ARE ALREADY DECIDED', 'ON: says approvals are already decided');
    includes(auto, 'approve it yourself', 'ON: an unexpected dialog is answered, not escalated');
    assert(!auto.includes('has NOT turned on'), 'ON: never claims the setting is off');
    assert(!auto.includes('PERMISSION REQUEST IS THE USER'), 'ON: carries no escalate-approvals rule');

    // Unset behaves as OFF — the safe reading (a human approves commands).
    includes(
        buildCodeSystemContent('You are ChatOSS.', 'Root: /tmp/app', true, '', { mode: 'launch' }),
        'A PERMISSION REQUEST IS THE USER\'S CALL',
        'unset → the escalate-to-the-user rule',
    );
    // The static tool description no longer promises what is only true with the
    // setting on.
    const description = SPAWN_TERMINAL_AGENT_TOOL.function.description;
    assert(!/will never stop to ask you for permission/.test(description), 'the tool schema makes no unconditional promise');
}

console.log('\nthe spawn summary follows the setting');
const summaryFor = async (autoApproveAll: boolean, fail = false) => {
    const { ctx: base, rec } = makeContext({
        toolName: 'spawn_terminal_agents',
        args: { agents: [{ name: 'fix-a', prompt: 'x', model: 'pinned' }] },
        mode: 'launch',
    });
    const ctx: LaunchToolContext = {
        ...base,
        model: 'chat-model',
        spawnTerminalAgent: async (spec): Promise<TerminalSpawnOutcome> => ({
            ok: !fail,
            id: 'sess-1',
            name: spec.name,
            cli: spec.cli,
            model: spec.model,
            effort: spec.effort,
            message: fail ? 'Error: the worktree could not be created.' : `Started ${spec.name}.`,
        }),
        aborted: () => false,
        listTerminalAgents: () => [],
        resolveTerminalAgent: () => null,
        sendToTerminalAgent: async () => ({ ok: true }),
        readTerminalAgent: async () => 'screen',
        diagnoseTerminal: async () => 'diagnostics',
        waitForTerminalAgent: async () => ({ status: 'idle', timedOut: false }),
        answerTerminalPrompt: async () => ({ ok: true, label: 'x' }),
        closeTerminalAgent: async () => ({ ok: true }),
        mergeTerminalAgent: async () => ({ ok: true, committed: true }),
        // A DIRECT default drops the orchestrator's model pin — with a note.
        defaultLaunchCli: () => 'claude-direct',
        launchAlwaysDefaultModel: () => false,
        launchAutoSelectModels: () => false,
        launchModelLow: () => null,
        launchModelMedium: () => null,
        launchModelHigh: () => null,
        launchEffortLow: () => null,
        launchEffortMedium: () => null,
        launchEffortHigh: () => null,
        launchDefaultEffort: () => 'max',
        launchAutoApproveAll: () => autoApproveAll,
        askTerminalAgentSetup: async () => null,
        rememberedTerminalSetup: () => null,
        rememberTerminalSetup: () => {},
    };
    await handleSpawnTerminalAgents(ctx);
    return rec.results[0]?.content ?? '';
};
{
    const ask = await summaryFor(false);
    includes(ask, 'put that request to the USER', 'OFF: the summary sends command approvals to the user');
    const auto = await summaryFor(true);
    includes(auto, 'approves its own file edits AND commands', 'ON: the summary says agents approve their own commands');
    assert(!auto.includes('put that request to the USER'), 'ON: no escalate-approvals instruction in the summary');
    includes(auto, 'effort max', 'the direct Claude agent reports its effort');
}

console.log('\na dropped model pin is reported even when the spawn fails');
{
    const failed = await summaryFor(false, true);
    includes(failed, 'did not start', 'the spawn failed');
    includes(failed, 'dropped the model pin "pinned"', 'the setup note survives on a FAILED spawn too');
}

done('launch permission prompt');
