// Run: npx tsx src/lib/launchEffortMap.test.ts
//
// The model→effort map the launch server reads. Pure, so it is worth pinning: the
// server applies whatever this produces to EVERY request for that model, including
// ones the user starts by hand with `chatoss launch`, so a wrong entry is not
// confined to Launch mode.

import assert from 'node:assert/strict';
import { buildLaunchEffortMap, LAUNCH_DEFAULT_EFFORT_KEY } from './launchServer';

// Only complete pairs make it in. A tier with a model but no effort must leave the
// model alone rather than inventing a default — an injected effort changes how the
// model behaves for every session that uses it.
assert.deepEqual(
    buildLaunchEffortMap({
        low: { model: 'glm-5.3-flash:cloud', effort: 'low' },
        medium: { model: 'glm-5.3:cloud', effort: null },
        high: { model: 'deepseek-v4-pro:cloud', effort: 'max' },
    }),
    { 'glm-5.3-flash:cloud': 'low', 'deepseek-v4-pro:cloud': 'max' },
    'only tiers with BOTH a model and an effort are exported',
);

// A tier with an effort but no model has nothing to key on.
assert.deepEqual(
    buildLaunchEffortMap({
        low: { model: null, effort: 'low' },
        medium: { model: '', effort: 'high' },
        high: { model: null, effort: null },
    }),
    {},
    'an effort with no model is dropped',
);

// 🔴 One model on several tiers: the HIGHEST tier wins, because the map is built
// low → medium → high. Rounding an ambiguous mapping UP is the safer direction —
// under-thinking a hard task is a worse failure than over-thinking an easy one.
assert.deepEqual(
    buildLaunchEffortMap({
        low: { model: 'one-model', effort: 'low' },
        medium: { model: 'one-model', effort: 'medium' },
        high: { model: 'one-model', effort: 'max' },
    }),
    { 'one-model': 'max' },
    'a model shared across tiers keeps the highest tier effort',
);

// Whitespace is not a value.
assert.deepEqual(
    buildLaunchEffortMap({
        low: { model: '  ', effort: 'low' },
        medium: { model: 'm', effort: '   ' },
        high: { model: null, effort: null },
    }),
    {},
    'whitespace-only entries are dropped',
);

// The user's DEFAULT effort (Settings → Agents) rides under "*" — the server's
// fallback for a model with no tier entry (a hand-typed `chatoss launch`, a
// lost per-launch handle). It never displaces a tier's own entry.
assert.deepEqual(
    buildLaunchEffortMap(
        {
            low: { model: 'glm-5.3-flash:cloud', effort: 'low' },
            medium: { model: null, effort: null },
            high: { model: null, effort: null },
        },
        'max',
    ),
    { 'glm-5.3-flash:cloud': 'low', [LAUNCH_DEFAULT_EFFORT_KEY]: 'max' },
    'the default is exported under "*", beside the tier entries',
);
assert.equal(LAUNCH_DEFAULT_EFFORT_KEY, '*', 'the key launch.rs DEFAULT_EFFORT_KEY reads');
assert.deepEqual(
    buildLaunchEffortMap({ low: { model: null, effort: null }, medium: { model: null, effort: null }, high: { model: null, effort: null } }, null),
    {},
    'no default configured → no "*" entry',
);

// ── Per-launch overrides (card 11) ───────────────────────────────────────────
//
// The map above is the DEFAULT the launch server falls back to. The per-launch
// choice travels the OTHER way: the engine passes `--effort` per spawned agent
// (buildLaunchCommand), the `chatoss` CLI registers the launch with the server,
// and the agent carries its own effort on every request — so two agents on the
// SAME model with different intended efforts no longer collide on the map's
// single entry (the map kept the highest tier's, silently over-thinking the
// easy task).

import { buildLaunchCommand } from './launchCommand';

// Two agents, ONE model, TWO efforts: the argv must differ by exactly the
// --effort each launch chose — this is the collision this card fixes.
const lowAgent = buildLaunchCommand({ cli: 'opencode', model: 'glm-5.3:cloud', effort: 'low' });
const maxAgent = buildLaunchCommand({ cli: 'opencode', model: 'glm-5.3:cloud', effort: 'max' });
assert.deepEqual(
    lowAgent.args,
    ['launch', 'opencode', '--model', 'glm-5.3:cloud', '--effort', 'low'],
    'a low-effort agent carries --effort low',
);
assert.deepEqual(
    maxAgent.args,
    ['launch', 'opencode', '--model', 'glm-5.3:cloud', '--effort', 'max'],
    'a max-effort agent on the SAME model carries --effort max',
);
assert.notDeepEqual(lowAgent.args, maxAgent.args, 'same model + different effort = different launches');

// No effort → no flag: the launch falls back to the model→effort map, exactly
// as before. A blank effort must never mint an empty `--effort ''`.
const noEffort = buildLaunchCommand({ cli: 'codex', model: 'gemma4:12b' });
const blankEffort = buildLaunchCommand({ cli: 'codex', model: 'gemma4:12b', effort: '   ' });
assert.deepEqual(
    noEffort.args,
    ['launch', 'codex', '--model', 'gemma4:12b', '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'],
    'no effort → the argv is unchanged (the map is the fallback)',
);
assert.deepEqual(blankEffort.args, noEffort.args, 'a blank effort is no effort at all');

// The effort sits AFTER --model and BEFORE the permission flags, so the flag
// order stays stable for the launchCommand argv tests that pin it.
const ordered = buildLaunchCommand({ cli: 'claude', model: 'm', effort: 'high' });
assert.deepEqual(
    ordered.args,
    ['launch', 'claude', '--model', 'm', '--effort', 'high', '--permission-mode', 'acceptEdits'],
    '--effort lands between --model and the permission flags',
);

console.log('All launchEffortMap tests passed.');
