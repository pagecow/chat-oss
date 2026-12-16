// Scoped test for the Plan card's two build paths — Agent ("Approve & build")
// and Auto ("Approve & build (Auto)"). Both engine methods (approvePlan /
// approvePlanAuto in useChat.ts) are thin useCallback wrappers over the
// pure `approvePlanInMode` helper; this test drives that helper directly with a
// fake engine object (fake setMode + runTurn, a plain object — the same style as
// interactionHandlers.test.ts), so it pins the behavior without rendering React.
//
// Run: npx tsx src/code/turn/planAutoBuild.test.ts
//
// What this guards (the things tsc cannot see):
//  - the Auto path calls setMode('auto') and runTurn with { mode: 'auto' };
//  - the Agent path STILL calls setMode('agent') and runTurn with { mode: 'agent' };
//  - both stamp the chosen plan message planStatus:'approved' in the history;
//  - both bail out (no setMode, no runTurn) when a turn is already running;
//  - both bail out when there is no conversation.

import assert from 'node:assert/strict';
import type { ChatMessage } from '../../components/ChatPanel';
import type { CodeMode } from '../codeEngineTypes';
import { approvePlanInMode, PLAN_BUILD_PROMPT, type PlanApprovalDeps } from './planApproval';

// Mirrors the engine's mode union via CodeMode rather than re-listing it — a
// hand-rolled copy broke the moment a sixth mode ('launch') was added.
type ModeCall = { mode: CodeMode };
type RunTurnCall = {
    conversationId: string;
    history: ChatMessage[];
    content: string;
    options?: { mode: ModeCall['mode'] };
    images?: string[];
};

/** Build a fake engine object: a conversation plus spies for setMode/runTurn. */
function makeFake(conversation: PlanApprovalDeps['conversation'], isRunning = false) {
    const modeCalls: ModeCall[] = [];
    const runTurnCalls: RunTurnCall[] = [];
    const setMode = (mode: ModeCall['mode']) => modeCalls.push({ mode });
    const runTurn = (
        conversationId: string,
        history: ChatMessage[],
        content: string,
        options?: { mode: ModeCall['mode'] },
        images?: string[],
    ) => {
        runTurnCalls.push({ conversationId, history, content, options, images });
    };
    return {
        deps: (mode: 'agent' | 'auto', messageId: string): PlanApprovalDeps => ({
            conversation,
            messageId,
            mode,
            isRunning,
            setMode,
            runTurn,
        }),
        modeCalls,
        runTurnCalls,
    };
}

function planMessage(id: string): ChatMessage {
    return {
        id,
        role: 'assistant',
        content: '## Plan\n1. Do the thing\n2. Verify the thing',
        isPlan: true,
        planStatus: 'pending',
        timestamp: 1,
    };
}

let failures = 0;
const checks: string[] = [];
function check(label: string, fn: () => void) {
    try {
        fn();
        checks.push(`  ✓ ${label}`);
    } catch (err) {
        failures += 1;
        checks.push(`  ✗ ${label}\n      ${(err as Error).message}`);
    }
}

// ── Agent path (the existing "Approve & build") ───────────────────────────
{
    const planId = 'plan-1';
    const otherId = 'msg-0';
    const conversation = {
        id: 'conv-1',
        messages: [
            { id: otherId, role: 'user' as const, content: 'Plan the feature', timestamp: 0 },
            planMessage(planId),
        ],
    };
    const fake = makeFake(conversation);
    const ok = approvePlanInMode(fake.deps('agent', planId));

    check('agent: returns true (a turn was started)', () => assert.equal(ok, true));
    check('agent: setMode called exactly once', () => assert.equal(fake.modeCalls.length, 1));
    check('agent: setMode called with "agent"', () => assert.equal(fake.modeCalls[0]?.mode, 'agent'));
    check('agent: runTurn called exactly once', () => assert.equal(fake.runTurnCalls.length, 1));
    check('agent: runTurn uses the conversation id', () =>
        assert.equal(fake.runTurnCalls[0]?.conversationId, 'conv-1'));
    check('agent: runTurn options.mode is "agent" (unchanged behavior)', () =>
        assert.equal(fake.runTurnCalls[0]?.options?.mode, 'agent'));
    check('agent: runTurn content is the shared build prompt', () =>
        assert.equal(fake.runTurnCalls[0]?.content, PLAN_BUILD_PROMPT));
    check('agent: the chosen plan message is stamped approved in history', () => {
        const stamped = fake.runTurnCalls[0]?.history.find((m) => m.id === planId);
        assert.equal(stamped?.planStatus, 'approved');
    });
    check('agent: the non-plan message is left untouched in history', () => {
        const other = fake.runTurnCalls[0]?.history.find((m) => m.id === otherId);
        assert.equal(other?.planStatus, undefined);
    });
}

// ── Auto path (the new "Approve & build (Auto)") ──────────────────────────
{
    const planId = 'plan-2';
    const conversation = {
        id: 'conv-2',
        messages: [planMessage(planId)],
    };
    const fake = makeFake(conversation);
    const ok = approvePlanInMode(fake.deps('auto', planId));

    check('auto: returns true (a turn was started)', () => assert.equal(ok, true));
    check('auto: setMode called exactly once', () => assert.equal(fake.modeCalls.length, 1));
    check('auto: setMode called with "auto"', () => assert.equal(fake.modeCalls[0]?.mode, 'auto'));
    check('auto: runTurn called exactly once', () => assert.equal(fake.runTurnCalls.length, 1));
    check('auto: runTurn uses the conversation id', () =>
        assert.equal(fake.runTurnCalls[0]?.conversationId, 'conv-2'));
    check('auto: runTurn options.mode is "auto"', () =>
        assert.equal(fake.runTurnCalls[0]?.options?.mode, 'auto'));
    check('auto: runTurn content is the shared build prompt', () =>
        assert.equal(fake.runTurnCalls[0]?.content, PLAN_BUILD_PROMPT));
    check('auto: the chosen plan message is stamped approved in history', () => {
        const stamped = fake.runTurnCalls[0]?.history.find((m) => m.id === planId);
        assert.equal(stamped?.planStatus, 'approved');
    });
}

// ── Guard: a turn already running bails out in BOTH modes ─────────────────
{
    const conversation = { id: 'conv-3', messages: [planMessage('plan-3')] };
    for (const mode of ['agent', 'auto'] as const) {
        const fake = makeFake(conversation, /* isRunning */ true);
        const ok = approvePlanInMode(fake.deps(mode, 'plan-3'));
        check(`${mode}: bails out (returns false) when a turn is already running`, () =>
            assert.equal(ok, false));
        check(`${mode}: no setMode when already running`, () => assert.equal(fake.modeCalls.length, 0));
        check(`${mode}: no runTurn when already running`, () =>
            assert.equal(fake.runTurnCalls.length, 0));
    }
}

// ── Guard: no conversation bails out in BOTH modes ────────────────────────
{
    for (const mode of ['agent', 'auto'] as const) {
        const fake = makeFake(/* conversation */ null);
        const ok = approvePlanInMode(fake.deps(mode, 'plan-4'));
        check(`${mode}: bails out (returns false) with no conversation`, () =>
            assert.equal(ok, false));
        check(`${mode}: no setMode with no conversation`, () =>
            assert.equal(fake.modeCalls.length, 0));
        check(`${mode}: no runTurn with no conversation`, () =>
            assert.equal(fake.runTurnCalls.length, 0));
    }
}

// ── The two paths must differ ONLY in mode ───────────────────────────────
// Same plan + conversation, run once per mode; everything except the mode flags
// must be identical, so the Auto path is provably not a different build prompt
// or a different history — just a different autonomy level.
{
    const planId = 'plan-5';
    const makeConv = () => ({
        id: 'conv-5',
        messages: [
            { id: 'u', role: 'user' as const, content: 'go', timestamp: 0 },
            planMessage(planId),
        ],
    });

    const agentFake = makeFake(makeConv());
    approvePlanInMode(agentFake.deps('agent', planId));
    const autoFake = makeFake(makeConv());
    approvePlanInMode(autoFake.deps('auto', planId));

    check('parity: both send the same build prompt', () =>
        assert.equal(agentFake.runTurnCalls[0]?.content, autoFake.runTurnCalls[0]?.content));
    check('parity: both build history of the same length', () =>
        assert.equal(
            agentFake.runTurnCalls[0]?.history.length,
            autoFake.runTurnCalls[0]?.history.length,
        ));
    check('parity: agent history stamps approved, auto history stamps approved', () =>
        assert.equal(
            agentFake.runTurnCalls[0]?.history.find((m) => m.id === planId)?.planStatus,
            autoFake.runTurnCalls[0]?.history.find((m) => m.id === planId)?.planStatus,
        ));
    check('parity: the modes themselves differ (agent vs auto)', () =>
        assert.notEqual(
            agentFake.runTurnCalls[0]?.options?.mode,
            autoFake.runTurnCalls[0]?.options?.mode,
        ));
}

console.log('planAutoBuild.test.ts — Plan card Agent vs Auto build paths');
console.log(checks.join('\n'));
console.log('');
if (failures > 0) {
    console.error(`FAILED — ${failures} assertion(s) failed`);
    process.exit(1);
}
console.log('all assertions passed');