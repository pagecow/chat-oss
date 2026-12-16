import assert from 'node:assert/strict';
import { buildSpawnModelOptions, CLOUD_EFFORT_LEVELS } from './spawnModelOptions';
import type { KanbanChatProps } from '../../kanban/KanbanSection';

// ── spawnModelOptions.test.ts ────────────────────────────────────────────────
//
// The model ladder both spawn cards offer (Orchestrate's sub-agent picker and
// Launch's terminal-agent setup). Two bugs are pinned here:
//
//   1. A NON-THINKING model must resolve to an EMPTY ladder, never `undefined`.
//      The cards fall back to the card-level ladder when a model's levels are
//      undefined, so an undefined here showed the PREVIOUS model's effort
//      buttons and would launch an agent with an effort its model rejects.
//   2. A PRE-SELECTED model that neither catalog knows (a Settings complexity
//      tier's model, a `userkey::…` id, a model pulled since the catalog was
//      read) must still be OFFERED. A <select> whose value matches no <option>
//      renders BLANK and silently submits the first option instead — i.e. the
//      agent quietly runs on a model nobody chose.

let pass = 0;
const eq = (actual: unknown, expected: unknown, msg: string) => {
    assert.deepEqual(actual, expected, msg);
    pass++;
};

const chat = {
    models: [
        { name: 'qwen3-coder:30b', basename: 'qwen3-coder', capabilities: ['thinking'], thinkLevels: ['low', 'high'], thinkDefault: 'medium' },
        { name: 'llama3:8b', basename: 'llama3', capabilities: ['completion'] },
        // A thinking model whose explicit ladder was never derived (/api/show
        // missed it): the capability alone must still yield a ladder.
        { name: 'deepseek:7b', basename: 'deepseek', capabilities: ['thinking'] },
    ],
    cloudModels: [
        { id: 'glm-5.3-flash', name: 'Glm-5.3-flash', capabilities: ['thinking'] },
        { id: 'plain-cloud', name: 'Plain cloud' },
    ],
} as unknown as Pick<KanbanChatProps, 'models' | 'cloudModels'>;

const byId = (id: string, extra: readonly string[] = []) =>
    buildSpawnModelOptions(chat, extra).find((m) => m.id === id);

// 1. Local + cloud are both offered, in that order, with their display labels.
eq(
    buildSpawnModelOptions(chat).map((m) => m.id),
    ['qwen3-coder:30b', 'llama3:8b', 'deepseek:7b', 'glm-5.3-flash', 'plain-cloud'],
    'local models come first, then saved cloud models',
);
eq(byId('qwen3-coder:30b')?.label, 'qwen3-coder', 'a local model uses its basename');
eq(byId('glm-5.3-flash')?.label, 'Glm-5.3-flash', 'a cloud model uses its display name');

// 2. 🔴 Ladders. A non-thinking model of either kind gets [], never undefined.
eq(byId('qwen3-coder:30b')?.thinkLevels, ['low', 'high'], 'an explicit local ladder is preserved');
eq(byId('qwen3-coder:30b')?.thinkDefault, 'medium', "the model's own default rides along");
eq(byId('llama3:8b')?.thinkLevels, [], 'a NON-thinking local model gets an EMPTY ladder');
eq(byId('plain-cloud')?.thinkLevels, [], 'a NON-thinking cloud model gets an EMPTY ladder');
eq(byId('deepseek:7b')?.thinkLevels, CLOUD_EFFORT_LEVELS, 'the thinking capability alone yields the full ladder');
eq(byId('glm-5.3-flash')?.thinkLevels, CLOUD_EFFORT_LEVELS, 'a thinking cloud model gets the full ladder');

// 3. 🔴 extraIds keeps a pre-selected model visible.
eq(byId('userkey::anthropic/opus', ['userkey::anthropic/opus'])?.label, 'userkey::anthropic/opus', 'an unknown pre-selected model is offered');
eq(
    byId('userkey::anthropic/opus', ['userkey::anthropic/opus'])?.thinkLevels,
    CLOUD_EFFORT_LEVELS,
    'an unknown model gets the full ladder — an ignored effort beats a swapped model',
);
eq(
    buildSpawnModelOptions(chat, ['qwen3-coder:30b']).filter((m) => m.id === 'qwen3-coder:30b').length,
    1,
    'an extraId already in a catalog is NOT duplicated',
);
eq(
    buildSpawnModelOptions(chat, ['', '   ']).map((m) => m.id).length,
    5,
    'blank extraIds add nothing',
);

// 4. No cloud models at all (signed out) still yields the local list.
eq(
    buildSpawnModelOptions({ models: chat.models, cloudModels: undefined } as never).map((m) => m.id),
    ['qwen3-coder:30b', 'llama3:8b', 'deepseek:7b'],
    'an absent cloud catalog is not an error',
);

console.log(`spawnModelOptions.test.ts — ${pass} assertions passed ✓`);
