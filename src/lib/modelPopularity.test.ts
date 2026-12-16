import assert from 'node:assert/strict';
import {
    codingIndexFor,
    intelligenceIndexFor,
    isOpenSourceModel,
    isVariantModel,
    parameterSummaryFor,
    popularityScoreFor,
    sweScoreFor,
    type ModelMeta,
} from './modelMeta';
import type { CloudModel } from './cloud';

const model = (id: string): CloudModel => ({
    id,
    name: id,
    tier: 'max',
    contextLength: 128000,
    pricing: { prompt: '0.000001', completion: '0.000002' },
});

const meta = new Map<string, ModelMeta>([
    [
        'anthropic/claude-opus-5.5',
        {
            created: 1_800_000_000,
            isOpenWeight: false,
            reportedBenchmarks: {
                artificialAnalysis: { intelligenceIndex: 71.2, codingIndex: 68.4 },
            },
        },
    ],
    [
        'qwen/qwen4-35b-a3b',
        {
            created: 1_800_000_100,
            isOpenWeight: true,
            huggingFaceId: 'Qwen/Qwen4-35B-A3B',
            reportedBenchmarks: {
                artificialAnalysis: { intelligenceIndex: 25 },
            },
        },
    ],
]);

// The live Artificial Analysis index is the intelligence sort key.
assert.equal(intelligenceIndexFor('anthropic/claude-opus-5.5', meta), 71.2);
assert.equal(intelligenceIndexFor('missing/model', meta), null);

// Coding falls back through AA agentic → AA coding → published SWE.
assert.equal(codingIndexFor('anthropic/claude-opus-5.5', meta), 68.4);
assert.equal(sweScoreFor('anthropic/claude-opus-5.5'), 97.0);
assert.equal(codingIndexFor('unknown/model', meta), null);

// Open/closed uses the supplemental override, then the explicit flag, then HF.
assert.equal(isOpenSourceModel('anthropic/claude-opus-5.5', meta), false);
assert.equal(isOpenSourceModel('qwen/qwen4-35b-a3b', meta), true);
assert.equal(isOpenSourceModel('missing/model', meta), null);

// Supplemental facts used by cards and sorts.
assert.equal(parameterSummaryFor('moonshotai/kimi-k3.1-pro'), '1T+ MoE · 1M context');
assert.equal(parameterSummaryFor('unknown/model'), null);

// Popularity blends the curated prior, live intelligence, coding, SWE, and a
// variant penalty — not an alphabetical fallback after a stale 18-row list.
const opus = popularityScoreFor(model('anthropic/claude-opus-5.5'), meta, 0);
const qwen = popularityScoreFor(model('qwen/qwen4-35b-a3b'), meta, 1);
assert.ok(opus > qwen, `expected curated frontier model (${opus}) to outrank ${qwen}`);
const batch = popularityScoreFor(model('anthropic/claude-opus-5.5:batch'), meta, 0);
assert.equal(opus - batch, 400, 'batch/alias variants take exactly the -400 penalty');
assert.equal(isVariantModel('~deepseek/deepseek-flash-latest'), true);
assert.equal(isVariantModel('deepseek/deepseek-v4-flash'), false);

// An unboosted model still gets a real score from its catalog position, so
// "popular" never collapses to "everything else, alphabetically".
const unboosted = popularityScoreFor(model('brand/new-model'), new Map(), 2);
assert.ok(unboosted > 0);
assert.ok(unboosted > popularityScoreFor(model('brand/older-model'), new Map(), 200));

// Exact web-parity fixture: the published Agentic Coding Index + the
// supplemental SWE/intelligence figures must reproduce the website's score.
const webMeta = new Map<string, ModelMeta>([
    [
        'moonshotai/kimi-k3.1-pro',
        {
            agenticCodingIndex: 53.172463768115946,
            reportedBenchmarks: { artificialAnalysis: { intelligenceIndex: 47 } },
        },
    ],
]);
assert.equal(
    popularityScoreFor(model('moonshotai/kimi-k3.1-pro'), webMeta, 0),
    1470,
    'popularity must match chatoss.ai/models for the same live inputs',
);
assert.equal(codingIndexFor('moonshotai/kimi-k3.1-pro', webMeta), 53.172463768115946);
assert.equal(sweScoreFor('moonshotai/kimi-k3.1-pro'), 94.8);
assert.equal(sweScoreFor('qwen/qwen3.8-max-0902'), 85.6);

console.log('modelPopularity tests passed');