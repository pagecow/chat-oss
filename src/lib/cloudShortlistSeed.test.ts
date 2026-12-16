// Tests for seeding the cloud shortlist after a LIVE upgrade
// (lib/cloudShortlistSeed.ts) and its App.tsx wiring.
//
// Run: npx tsx src/lib/cloudShortlistSeed.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLOUD_MODELS, type CloudModel } from './cloud';
import { LOCKED_CLOUD_PREVIEW_IDS, LOCKED_CLOUD_PREVIEW_MAX } from './lockedCloudPreview';
import {
    INITIAL_PLAN_HISTORY,
    SHORTLIST_SEED_FLAG_KEY,
    observePlan,
    shortlistSeedModels,
    type PlanHistory,
    type PlanObservation,
} from './cloudShortlistSeed';

const here = path.dirname(fileURLToPath(import.meta.url));
const appTsx = readFileSync(path.join(here, '../App.tsx'), 'utf8');

let passed = 0;
const check = (name: string, run: () => void) => {
    run();
    passed += 1;
    console.log(`  ✓ ${name}`);
};

// Replay a session's definitive observations; returns the index of each
// observation that counted as an upgrade.
const replay = (observations: PlanObservation[]): number[] => {
    let history: PlanHistory = INITIAL_PLAN_HISTORY;
    const upgrades: number[] = [];
    observations.forEach((observation, index) => {
        const step = observePlan(history, observation);
        history = step.history;
        if (step.upgraded) upgrades.push(index);
    });
    return upgrades;
};

check('signed out at launch → sign up + pay in the browser → paid: one upgrade', () => {
    // boot: no session; handoff: first status sample still free (webhook lag), then paid.
    assert.deepEqual(replay(['unpaid', 'unpaid', 'paid']), [2]);
});

check('a free or BYOK account that buys a cloud plan: one upgrade', () => {
    assert.deepEqual(replay(['unpaid', 'paid']), [1]);
});

check('paid at launch is never an upgrade — not even after a sign-out/sign-in', () => {
    assert.deepEqual(replay(['paid']), []);
    assert.deepEqual(replay(['paid', 'paid', 'paid']), []);
    assert.deepEqual(replay(['paid', 'unpaid', 'paid']), [], 'a returning subscriber is not re-seeded');
});

check('a paid user whose first status load failed (nothing definitive) is not an upgrade', () => {
    // App.tsx observes nothing while the session exists but the status has not
    // loaded, so the first definitive observation is simply 'paid'.
    const step = observePlan(INITIAL_PLAN_HISTORY, 'paid');
    assert.equal(step.upgraded, false);
    assert.deepEqual(step.history, { last: 'paid', everPaid: true });
});

check('re-observing the same state is a no-op (safe on every re-render)', () => {
    const unpaid = observePlan(INITIAL_PLAN_HISTORY, 'unpaid').history;
    assert.deepEqual(observePlan(unpaid, 'unpaid'), { history: unpaid, upgraded: false });
    assert.deepEqual(replay(['unpaid', 'paid', 'paid', 'paid']), [1], 'only the transition counts');
});

const m = (id: string): CloudModel => ({ id, name: id, tier: 'max' });
const fullCatalog: CloudModel[] = [m('mistralai/mistral-medium-3.5'), ...LOCKED_CLOUD_PREVIEW_IDS.map(m)];

check('after an upgrade, the seed is the curated set the user saw greyed out', () => {
    const seed = shortlistSeedModels(fullCatalog, new Set());
    assert.deepEqual(
        seed.map((model) => model.id),
        LOCKED_CLOUD_PREVIEW_IDS.slice(0, LOCKED_CLOUD_PREVIEW_MAX),
    );
});

check('models already saved (e.g. the auto-saved cloud default) are skipped', () => {
    const seed = shortlistSeedModels(fullCatalog, new Set([LOCKED_CLOUD_PREVIEW_IDS[1]]));
    assert.ok(!seed.some((model) => model.id === LOCKED_CLOUD_PREVIEW_IDS[1]));
    assert.equal(seed.length, LOCKED_CLOUD_PREVIEW_MAX - 1);
});

check("only models the new plan's gated catalog allows are seeded", () => {
    const lowGate = [m('deepseek/deepseek-v4.1-flash'), m('google/gemini-3.8-flash'), m('qwen/qwen3.6-plus')];
    assert.deepEqual(
        shortlistSeedModels(lowGate, new Set()).map((model) => model.id),
        ['deepseek/deepseek-v4.1-flash', 'google/gemini-3.8-flash'],
    );
});

check("a free user's fallback catalog yields nothing — the seed waits for the paid catalog", () => {
    // /api/models 401s a free user and App.tsx holds CLOUD_MODELS (the fallback)
    // until the post-upgrade refresh. If a curated id ever lands in the fallback,
    // the seed could fire early with a partial set and burn the once-only flag.
    assert.deepEqual(shortlistSeedModels(CLOUD_MODELS, new Set()), []);
    const fallbackIds = new Set(CLOUD_MODELS.map((model) => model.id));
    for (const id of LOCKED_CLOUD_PREVIEW_IDS) {
        assert.ok(!fallbackIds.has(id), `${id} must not be in the fallback catalog`);
    }
});

check('App.tsx wiring: definitive observations only, leader saves once, active model untouched', () => {
    assert.equal(SHORTLIST_SEED_FLAG_KEY, 'chatoss.cloudShortlistSeeded.v1');
    // "No session" only means signed out after the boot restore finished.
    assert.ok(appTsx.includes('setCloudBootDone(true);'), 'boot restore marks completion');
    const bootIdx = appTsx.indexOf('const session = await loadSession();');
    assert.ok(bootIdx !== -1 && appTsx.indexOf('} finally {', bootIdx) < appTsx.indexOf('setCloudBootDone(true);', bootIdx), 'completion is marked in a finally');

    const obsIdx = appTsx.indexOf('const planHistoryRef = useRef<PlanHistory>(INITIAL_PLAN_HISTORY);');
    assert.ok(obsIdx !== -1, 'plan history lives in a ref');
    const obs = appTsx.slice(obsIdx, appTsx.indexOf('}, [cloudSession, cloudStatus, cloudGate, cloudBootDone, savedCloudModelList]);', obsIdx));
    assert.ok(obs.includes("cloudSession && cloudStatus\n                ? cloudGate !== 'none'"), 'paid/unpaid read from a loaded status + gate');
    assert.ok(obs.includes('cloudBootDone && !cloudSession && !cloudStatus'), 'signed out counts only after the boot restore');
    assert.ok(obs.includes('if (!upgraded || savedCloudModelList.length > 0) return;'), 'only an upgrade with an empty shortlist');
    assert.ok(obs.includes('localStorage.getItem(SHORTLIST_SEED_FLAG_KEY)'), 'once per install');

    const seedIdx = appTsx.indexOf('if (!shortlistSeedPending || !isLeaderWindow()) return;');
    assert.ok(seedIdx !== -1, 'the save runs in the leader window only');
    const seed = appTsx.slice(seedIdx, appTsx.indexOf('}, [shortlistSeedPending, cloudModels, savedCloudModelList, savedModels]);', seedIdx));
    assert.ok(seed.includes('shortlistSeedModels(cloudModels,'), 'seeds from the TIER-GATED catalog');
    assert.ok(seed.includes('if (seed.length === 0) return;'), 'waits until the paid catalog has loaded');
    assert.ok(seed.includes("broadcastSetting('savedModels');"), 'other windows re-read the shortlist');
    assert.ok(seed.includes("localStorage.setItem(SHORTLIST_SEED_FLAG_KEY, '1');"), 'marks the install as seeded');
    assert.ok(!seed.includes('setModelName') && !seed.includes('changeModel'), 'never changes the active model');
});

check("the cloud auto-default waits for the Ollama check (a paid user's local model isn't swapped at launch)", () => {
    // cloudDefaultModel only applies when there are NO local models — but until
    // the Ollama check settles `models` just hasn't loaded, and a cloud status +
    // catalog that won the race switched a paid user's local default to a cloud
    // model (seen while verifying the seeding: ornith → claude-fable-5.1).
    const idx = appTsx.indexOf('const autoSavedCloudRef = useRef(false);');
    assert.ok(idx !== -1);
    const effect = appTsx.slice(idx, appTsx.indexOf('const menuConversation', idx));
    const guard = effect.indexOf("if (ollamaStatus === 'checking') return;");
    assert.ok(guard !== -1, 'bails while the Ollama status is still checking');
    assert.ok(guard < effect.indexOf('cloudDefaultModel(modelName'), 'the guard runs before the decision');
    assert.ok(effect.includes('}, [paidCloudUser, ollamaStatus, models.length,'), 're-runs when the status settles');
});

console.log(`\nAll ${passed} cloud-shortlist seed checks passed.`);
