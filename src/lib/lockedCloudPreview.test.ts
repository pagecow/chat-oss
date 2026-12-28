// Unit tests for the model picker's greyed-out "Cloud models" group contents
// (lib/lockedCloudPreview.ts).
//
// Run: npx tsx src/lib/lockedCloudPreview.test.ts

import assert from 'node:assert/strict';
import type { CloudModel } from './cloud';
import { LOCKED_CLOUD_PREVIEW_IDS, LOCKED_CLOUD_PREVIEW_MAX, lockedCloudPreview } from './lockedCloudPreview';

let passed = 0;
const check = (name: string, run: () => void) => {
    run();
    passed += 1;
    console.log(`  ✓ ${name}`);
};

const m = (id: string): CloudModel => ({ id, name: id, tier: 'max' });
const ids = (rows: CloudModel[]) => rows.map((row) => row.id);
// A live catalog carrying every curated id plus unrelated models.
const catalog: CloudModel[] = [m('mistralai/mistral-medium-3.5'), ...LOCKED_CLOUD_PREVIEW_IDS.map(m), m('z-ai/glm-5.1')];

check('the curated list is non-trivial, banned-creator-free, and larger than the cap', () => {
    assert.equal(LOCKED_CLOUD_PREVIEW_MAX, 5);
    assert.ok(LOCKED_CLOUD_PREVIEW_IDS.length > LOCKED_CLOUD_PREVIEW_MAX, 'spare ids so a retired model degrades gracefully');
    for (const id of LOCKED_CLOUD_PREVIEW_IDS) {
        assert.ok(!/^~?x-ai\//.test(id), `${id} is not a banned creator`);
        assert.ok(id.includes('/') && !id.includes(':'), `${id} is an OpenRouter id`);
    }
    assert.equal(new Set(LOCKED_CLOUD_PREVIEW_IDS).size, LOCKED_CLOUD_PREVIEW_IDS.length, 'no duplicates');
});

check('a signed-out user with nothing saved sees the first five curated flagships, in order', () => {
    assert.deepEqual(ids(lockedCloudPreview([], catalog)), LOCKED_CLOUD_PREVIEW_IDS.slice(0, 5));
});

check('ids missing from the live catalog are skipped (the next one fills in)', () => {
    const partial = catalog.filter((model) => model.id !== LOCKED_CLOUD_PREVIEW_IDS[0]);
    assert.deepEqual(ids(lockedCloudPreview([], partial)), LOCKED_CLOUD_PREVIEW_IDS.slice(1, 6));
});

check('no catalog (offline, or a picker without it) → only saved models (maybe none)', () => {
    assert.deepEqual(ids(lockedCloudPreview([], [])), []);
    assert.deepEqual(ids(lockedCloudPreview([m('z-ai/glm-5.2')], [])), ['z-ai/glm-5.2']);
});

check('saved models come first and are never dropped; the curated fill tops up to the cap', () => {
    const saved = [m('z-ai/glm-5.2'), m('moonshotai/kimi-k2.7-code')];
    assert.deepEqual(ids(lockedCloudPreview(saved, catalog)), [
        'z-ai/glm-5.2',
        'moonshotai/kimi-k2.7-code',
        ...LOCKED_CLOUD_PREVIEW_IDS.slice(0, 3),
    ]);
    const many = ['a/1', 'a/2', 'a/3', 'a/4', 'a/5', 'a/6', 'a/7'].map(m);
    assert.deepEqual(ids(lockedCloudPreview(many, catalog)), ids(many), 'all saved shown, no curated fill past the cap');
});

check('a saved model that is also curated appears once', () => {
    const saved = [m(LOCKED_CLOUD_PREVIEW_IDS[2])];
    const rows = ids(lockedCloudPreview(saved, catalog));
    assert.equal(rows.filter((id) => id === LOCKED_CLOUD_PREVIEW_IDS[2]).length, 1);
    assert.equal(rows[0], LOCKED_CLOUD_PREVIEW_IDS[2]);
    assert.equal(rows.length, LOCKED_CLOUD_PREVIEW_MAX);
});

check('xAI models never appear, even if saved before the ban', () => {
    const rows = ids(lockedCloudPreview([m('~x-ai/grok-4.5'), m('z-ai/glm-5.2')], catalog));
    assert.ok(!rows.some((id) => id.includes('x-ai/')));
    assert.equal(rows[0], 'z-ai/glm-5.2');
});

check('only x-ai is banned — other creators saved before are shown again', () => {
    const saved = [m('openai/gpt-5.5'), m('meta/llama-4'), m('bytedance-seed/seed-1-6'), m('z-ai/glm-5.2')];
    const rows = ids(lockedCloudPreview(saved, catalog));
    assert.deepEqual(rows.slice(0, 4), ids(saved));
});

check('the cap is adjustable', () => {
    assert.deepEqual(ids(lockedCloudPreview([], catalog, 2)), LOCKED_CLOUD_PREVIEW_IDS.slice(0, 2));
});

console.log(`\nAll ${passed} locked-cloud-preview checks passed.`);
