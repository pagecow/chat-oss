// Tests for the recommended first local model (lib/recommendedModel.ts) and its
// wiring: the Chat + Code no-model screens offer a one-click download of it, and
// it is the app-wide default model on a fresh install.
//
// Run: npx tsx src/lib/recommendedModel.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    EMPTY_PULL_PROGRESS,
    RECOMMENDED_LOCAL_MODEL,
    RECOMMENDED_LOCAL_MODEL_BYTES,
    RECOMMENDED_LOCAL_MODEL_SIZE,
    OLLAMA_MODEL_SEARCH_URL,
    accumulatePullProgress,
    formatDecimalGb,
    friendlyPullStatus,
    overallPullPercent,
    pulledBytes,
    type PullProgress,
} from './recommendedModel';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(path.join(here, rel), 'utf8');

let passed = 0;
const check = (name: string, run: () => void) => {
    run();
    passed += 1;
    console.log(`  ✓ ${name}`);
};

check('the recommended model is ornith-1.5:9b, a pullable Ollama tag', () => {
    assert.equal(RECOMMENDED_LOCAL_MODEL, 'ornith-1.5:9b');
    // A plain library tag: "family:tag", no "/" (that would read as an
    // OpenRouter cloud id and handlePullModel refuses those), no ":cloud".
    assert.match(RECOMMENDED_LOCAL_MODEL, /^[a-z0-9.-]+:[a-z0-9.]+$/);
    assert.ok(!RECOMMENDED_LOCAL_MODEL.includes('/'));
    assert.ok(!/[:-]cloud$/.test(RECOMMENDED_LOCAL_MODEL));
    assert.equal(RECOMMENDED_LOCAL_MODEL_SIZE, '6.6 GB');
    assert.equal(OLLAMA_MODEL_SEARCH_URL, 'https://ollama.com/search');
});

check('friendly pull status labels', () => {
    assert.equal(friendlyPullStatus('starting'), 'Starting download…');
    assert.equal(friendlyPullStatus('pulling manifest'), 'Starting download…');
    assert.equal(friendlyPullStatus(''), 'Starting download…');
    assert.equal(friendlyPullStatus('pulling 852922174ee4'), 'Downloading…');
    assert.equal(friendlyPullStatus('verifying sha256 digest'), 'Verifying…');
    assert.equal(friendlyPullStatus('writing manifest'), 'Finishing up…');
    assert.equal(friendlyPullStatus('removing any unused layers'), 'Finishing up…');
    assert.equal(friendlyPullStatus('success'), 'Done');
    // An unknown status (a future Ollama) passes through untouched.
    assert.equal(friendlyPullStatus('Something new'), 'Something new');
});

check('the size label matches the byte total (weights + vision projector, decimal GB)', () => {
    assert.equal(RECOMMENDED_LOCAL_MODEL_BYTES, 5_629_109_056 + 921_704_448);
    assert.equal(`${formatDecimalGb(RECOMMENDED_LOCAL_MODEL_BYTES)} GB`, RECOMMENDED_LOCAL_MODEL_SIZE);
    assert.equal(formatDecimalGb(0), '0.0');
    assert.equal(formatDecimalGb(-5), '0.0');
    assert.equal(formatDecimalGb(2_812_345_678), '2.8');
});

check('per-layer pull progress folds into one monotonic overall percent', () => {
    const WEIGHTS = 5_629_109_056;
    const PROJECTOR = 921_704_448;
    const events: Array<[number | undefined, number | undefined]> = [
        [undefined, undefined], // pulling manifest
        [0, WEIGHTS],
        [WEIGHTS / 2, WEIGHTS],
        [WEIGHTS, WEIGHTS],
        [0, PROJECTOR], // the second layer restarts at 0 — overall must not
        [PROJECTOR / 2, PROJECTOR],
        [PROJECTOR, PROJECTOR],
        [undefined, undefined], // verifying / writing manifest
    ];
    let acc: PullProgress = EMPTY_PULL_PROGRESS;
    let last = -1;
    const seen: number[] = [];
    for (const [completed, total] of events) {
        acc = accumulatePullProgress(acc, completed, total);
        const pct = overallPullPercent(acc, RECOMMENDED_LOCAL_MODEL_BYTES);
        assert.ok(pct >= last, `overall percent never goes backwards (${last} → ${pct})`);
        last = pct;
        seen.push(pct);
    }
    assert.equal(seen[1], 0);
    assert.equal(seen[2], 42, 'half the weights ≈ 42% of the whole download');
    assert.equal(seen[3], 85, 'all the weights ≈ 85%');
    assert.equal(seen[4], 85, 'the projector starting does not reset progress');
    assert.equal(pulledBytes(acc), RECOMMENDED_LOCAL_MODEL_BYTES);
    assert.equal(seen[seen.length - 1], 99, 'never 100% until Ollama reports success');
});

check('feeding the same event twice is a no-op (safe during render)', () => {
    const a = accumulatePullProgress(EMPTY_PULL_PROGRESS, 100, 1000);
    assert.deepEqual(accumulatePullProgress(a, 100, 1000), a);
    assert.equal(accumulatePullProgress(a, 100, 1000), a, 'returns the same object');
    const b = accumulatePullProgress(a, 50, 200); // new layer
    assert.deepEqual(accumulatePullProgress(b, 50, 200), b);
    assert.equal(pulledBytes(b), 1050);
    assert.equal(overallPullPercent(b, 0), 0, 'no total → 0, never NaN');
});

check('App.tsx defaults a fresh install to the recommended model', () => {
    const app = read('../App.tsx');
    assert.ok(app.includes("import { RECOMMENDED_LOCAL_MODEL } from './lib/recommendedModel'"));
    assert.ok(app.includes('const DEFAULT_MODEL = RECOMMENDED_LOCAL_MODEL;'));
    // The old RAM-laddered gemma4 suggestion is gone — one recommendation.
    assert.ok(!app.includes('suggestGemma4Model'));
    assert.ok(!app.includes("const DEFAULT_MODEL = 'gemma4:12b'"));
});

check('Chat and Code no-model screens offer the one-click download', () => {
    const chatPanel = read('../components/ChatPanel.tsx');
    const codePane = read('../code/CodeChatPane.tsx');
    const card = read('../components/RecommendedModelDownload.tsx');
    for (const [name, src] of [['ChatPanel', chatPanel], ['CodeChatPane', codePane]] as const) {
        assert.ok(src.includes('<RecommendedModelDownload'), `${name} renders RecommendedModelDownload`);
        assert.ok(src.includes('RECOMMENDED_LOCAL_MODEL'), `${name} names the recommended model`);
        assert.ok(!src.includes('Find a model on Ollama'), `${name} no longer sends users off to search first`);
    }
    // The card pulls in-app and shows progress; browsing Ollama stays a secondary option.
    assert.ok(card.includes('onDownload'));
    assert.ok(card.includes('friendlyPullStatus'));
    assert.ok(card.includes('pull-fill'));
    assert.ok(card.includes('OLLAMA_MODEL_SEARCH_URL'));
});

console.log(`\nAll ${passed} recommended-model checks passed.`);
