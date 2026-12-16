// 🔴 MODELS' MIGRATION ONTO THE SHARED ENGINE — the data + prompt guards.
//
// Run: npx tsx src/models/modelsMigration.test.ts
//
// Same shape as connect/connectMigration.test.ts, and for the same reason: a
// wiring bug shows up as a failing test, but a data-shape bug shows up as a
// user's missing conversation. The load-bearing assertion is the ROLLBACK one.

import assert from 'node:assert/strict';
import { adoptModelsConversation, MODELS_CHATS_LS_KEY } from './modelsStorage';
import { buildModelsSystemContent, joinModelsContext, openModelsTurn } from './modelsSurface';
import { MODELS_AGENT_PREAMBLE, MODELS_TOOLS_HINT, modelsToolDefinitions, type ModelsToolContext } from '../lib/modelsTools';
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

// Every field ModelsConversation declares — a partial fixture would be a test
// that cannot fail.
const storedRow = {
    id: 'm-1',
    title: 'Find a cheap coding model',
    messages: [
        { id: 'a', role: 'user', content: 'what should I use' },
        { id: 'b', role: 'assistant', content: 'Saved qwen3-coder to your picker.' },
    ],
    model: 'qwen3:30b',
    think: true,
    thinkLevel: 'medium',
    unread: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_900_000,
    lastToolRunAt: 1_700_000_800_000,
    lastClickedAt: 1_700_000_500_000,
    compaction: { summary: 'earlier: compared 4 models', anchorMessageId: 'a', coveredThrough: 1 },
    messagesLoaded: true,
    messageCount: 2,
};

// ── 1. The read migration is additive ──────────────────────────────────────
{
    const widened = adoptModelsConversation(storedRow) as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(storedRow)) {
        eq(widened[key], value, `🔴 the read migration DROPPED "${key}" — that is a user's chat losing content on load`);
    }
    eq(widened.projectRoot, null, 'a Models chat has no project: projectRoot must be null');
}

// ── 2. Re-reading a migrated row is a no-op ────────────────────────────────
{
    const once = adoptModelsConversation(storedRow);
    eq(adoptModelsConversation(once), once, 'adopting an already-migrated row must be idempotent');
}

// ── 3. 🔴 THE ROLLBACK GUARANTEE ───────────────────────────────────────────
{
    const savedByCodeEngine: Record<string, unknown> = {
        ...(adoptModelsConversation(storedRow) as unknown as Record<string, unknown>),
        mode: 'agent',
        pinned: false,
        sessionTokensUsed: 99,
        attachedBoardIds: [],
    };
    const asReadByOldEngine = Object.fromEntries(
        Object.keys(storedRow).map((key) => [key, savedByCodeEngine[key]]),
    );
    eq(
        asReadByOldEngine,
        storedRow,
        '🔴 ROLLBACK BROKEN: after the shared engine widens and re-saves a Models chat, the old ' +
            'engine no longer reads back what it wrote.',
    );
}

eq(MODELS_CHATS_LS_KEY, 'chatoss.models.chats.v1', 'the Models localStorage key must not change');

// ── 4. Models keeps its own prompt, with BOTH context blocks ───────────────
{
    const context = joinModelsContext('# Model picker\n- qwen3:30b (active)', 'Cloud catalog: 300 models');
    const prompt = buildModelsSystemContent({
        systemPrompt: 'You are ChatOSS.',
        context,
        toolsEnabled: true,
        contextPreamble: '',
        webSearch: false,
        webBackground: false,
    });
    ok(prompt.includes(MODELS_AGENT_PREAMBLE), 'Models keeps its picker preamble');
    ok(prompt.includes(MODELS_TOOLS_HINT), 'Models keeps its tools hint');
    ok(prompt.includes(SAFETY_GUIDELINES), 'the safety guidelines are unconditional');
    ok(prompt.includes(ASK_QUESTION_HINT), 'ask_question is advertised, so its hint must be too');
    // 🔴 BOTH blocks, in the old order. Models is the one surface with two, and
    // dropping the catalog line would quietly tell the agent no catalog exists.
    ok(prompt.includes('# Model picker'), 'the picker snapshot is folded in');
    ok(prompt.includes('Cloud catalog: 300 models'), '🔴 the catalog line is folded in too');
    ok(
        prompt.indexOf('# Model picker') < prompt.indexOf('Cloud catalog:'),
        'picker before catalog line, as the old prompt had it',
    );

    for (const marker of [
        'You are a coding agent working directly in the user',
        'This is the project you are working in',
        'After making code changes, VERIFY they work',
    ]) {
        ok(!prompt.includes(marker), `🔴 Models was handed the Code agent's prompt ("${marker}…")`);
    }
}

// ── 5. The surface executor disowns foreign tools ──────────────────────────
{
    const ctx = (): ModelsToolContext => ({
        catalog: [],
        meta: new Map(),
        locals: [],
        customRows: [],
        savedModels: [],
        activeModel: 'qwen3:30b',
        canRunCloud: false,
        onSaveModel: () => {},
        onUnsaveModel: () => {},
        onSelectModel: () => {},
        onCloudSelect: () => {},
    });
    const turn = openModelsTurn(ctx);
    eq(await turn.execute('read_file', '{}'), null, 'a foreign tool must come back null, not an error string');
    ok(modelsToolDefinitions.length > 0, 'Models advertises tools');
    const picker = await turn.execute('list_picker', '{}');
    ok(typeof picker === 'string' && picker.startsWith('# Model picker'), 'its own tool is executed');

    // 🔴 The context is built at TURN START, not captured earlier: the user may
    // save or remove picker rows between turns.
    let built = 0;
    const counting = (): ModelsToolContext => {
        built += 1;
        return ctx();
    };
    openModelsTurn(counting);
    openModelsTurn(counting);
    eq(built, 2, 'each turn rebuilds the picker context from current state');
}

// ── 6. `mutated` is per turn, and the verify pass reconciles against the PICKER
{
    const ctx = (): ModelsToolContext => ({
        catalog: [],
        meta: new Map(),
        locals: [],
        customRows: [],
        savedModels: [],
        activeModel: 'qwen3:30b',
        canRunCloud: false,
        onSaveModel: () => {},
        onUnsaveModel: () => {},
        onSelectModel: () => {},
        onCloudSelect: () => {},
    });
    const a = openModelsTurn(ctx);
    eq(a.mutated(), false, 'a fresh turn has mutated nothing');
    ok(a.makesClaims('I saved that model to your picker.'), 'claim detection still fires');
    ok(!a.makesClaims('Here is how context windows work.'), 'plain prose is not a claim');
    const prompt = a.buildVerifyPrompt('that you saved a model', { readBoard: () => null });
    ok(prompt !== null && prompt.includes('# Model picker'), 'the verify prompt quotes the real picker');
    ok(
        prompt !== null && !prompt.includes('no files were changed'),
        '🔴 Models must not be reconciled against FILE changes — the Code engine\'s notion of ' +
            'truth is true here and useless.',
    );
    eq(a.claimsFallback, 'that you changed the picker', 'the fallback describes the picker');
}

console.log(
    `modelsMigration: ${n} assertions passed — read migration is additive + reversible, both ` +
        `context blocks survive, turn ports are per-turn.`,
);
