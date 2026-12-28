// Unit tests for cloudDefaultModel — the pure decision behind the cloud-only
// default-model pick (see App.tsx). A paid cloud user with no local models must
// not sit on `gemma4:12b` (a local tag that can't exist without a pull), but an
// Ollama user with models installed must never be touched. A brand-new cloud
// user has saved nothing, so the pick falls back to the live tier-gated catalog.
//
// Run: npx tsx src/lib/cloudDefaultModel.test.ts

import assert from 'node:assert/strict';
import { cloudDefaultModel, type CloudModel } from './cloud';

const saved: CloudModel[] = [
    { id: 'z-ai/glm-5.2', name: 'GLM-5.2', tier: 'plus', contextLength: 1000000, capabilities: ['thinking', 'tools'] },
    { id: 'moonshotai/kimi-k2.7-code', name: 'Kimi K2.7 Code', tier: 'plus', contextLength: 262144, capabilities: ['thinking', 'tools'] },
];

// A live tier-gated catalog (what /api/models returns after sign-in). The first
// entry is an arbitrary-but-runnable model the user has never saved.
const catalog: CloudModel[] = [
    { id: 'deepseek/deepseek-v4-flash', name: 'DeepSeek V4 Flash', tier: 'plus', contextLength: 131072, capabilities: ['thinking', 'tools'] },
    { id: 'z-ai/glm-5.2', name: 'GLM-5.2', tier: 'plus', contextLength: 1000000, capabilities: ['thinking', 'tools'] },
];

const checks: Array<[string, () => void]> = [
    [
        'local default + no local models + saved cloud → first saved cloud model (saved beats catalog)',
        () => {
            assert.equal(cloudDefaultModel('gemma4:12b', saved, catalog, false), 'z-ai/glm-5.2');
        },
    ],
    [
        'BRAND-NEW cloud user (nothing saved) → falls back to the live catalog',
        () => {
            assert.equal(cloudDefaultModel('gemma4:12b', [], catalog, false), 'deepseek/deepseek-v4-flash');
        },
    ],
    [
        'brand-new user + empty catalog too → nothing to default to',
        () => {
            assert.equal(cloudDefaultModel('gemma4:12b', [], [], false), null);
        },
    ],
    [
        'current default is already a cloud model → no override',
        () => {
            assert.equal(cloudDefaultModel('moonshotai/kimi-k2.7-code', saved, catalog, false), null);
        },
    ],
    [
        'local models installed (an Ollama user) → never override',
        () => {
            assert.equal(cloudDefaultModel('gemma4:12b', saved, catalog, true), null);
        },
    ],
    [
        'no saved cloud models but local models installed → never override (catalog ignored too)',
        () => {
            assert.equal(cloudDefaultModel('gemma4:12b', [], catalog, true), null);
        },
    ],
    [
        'empty current model → no override',
        () => {
            assert.equal(cloudDefaultModel('', saved, catalog, false), null);
        },
    ],
    [
        'whitespace-only current model → no override',
        () => {
            assert.equal(cloudDefaultModel('   ', saved, catalog, false), null);
        },
    ],
    [
        'custom (userkey::) default is left alone — BYOK users pick themselves',
        () => {
            assert.equal(cloudDefaultModel('userkey::local-llm', saved, catalog, false), null);
        },
    ],
    [
        'banned saved model is skipped in favor of a legitimate saved one',
        () => {
            const bannedFirst: CloudModel[] = [
                { id: 'x-ai/grok-4.2', name: 'Grok 4.2', tier: 'max', contextLength: 131072, capabilities: ['thinking', 'tools'] },
                { id: 'z-ai/glm-5.2', name: 'GLM-5.2', tier: 'plus', contextLength: 1000000, capabilities: ['thinking', 'tools'] },
            ];
            assert.equal(cloudDefaultModel('gemma4:12b', bannedFirst, catalog, false), 'z-ai/glm-5.2');
        },
    ],
    [
        'banned saved model with no legit saved → falls through to the catalog',
        () => {
            const bannedOnly: CloudModel[] = [
                { id: 'x-ai/grok-4.2', name: 'Grok 4.2', tier: 'max', contextLength: 131072, capabilities: ['thinking', 'tools'] },
            ];
            assert.equal(cloudDefaultModel('gemma4:12b', bannedOnly, catalog, false), 'deepseek/deepseek-v4-flash');
        },
    ],
    [
        'banned models are skipped in the catalog fallback too',
        () => {
            const bannedCatalog: CloudModel[] = [
                { id: 'x-ai/grok-4.2', name: 'Grok 4.2', tier: 'max', contextLength: 131072, capabilities: ['thinking', 'tools'] },
                { id: '~x-ai/grok-4.2', name: 'Grok 4.2 (latest)', tier: 'max', contextLength: 131072, capabilities: ['thinking', 'tools'] },
                { id: 'deepseek/deepseek-v4-flash', name: 'DeepSeek V4 Flash', tier: 'plus', contextLength: 131072, capabilities: ['thinking', 'tools'] },
            ];
            assert.equal(cloudDefaultModel('gemma4:12b', [], bannedCatalog, false), 'deepseek/deepseek-v4-flash');
        },
    ],
    [
        'only x-ai is banned — an OpenAI catalog model is eligible again',
        () => {
            const openaiCatalog: CloudModel[] = [
                { id: 'openai/gpt-6', name: 'GPT-6', tier: 'max', contextLength: 262144, capabilities: ['thinking', 'tools'] },
                { id: 'deepseek/deepseek-v4-flash', name: 'DeepSeek V4 Flash', tier: 'plus', contextLength: 131072, capabilities: ['thinking', 'tools'] },
            ];
            assert.equal(cloudDefaultModel('gemma4:12b', [], openaiCatalog, false), 'openai/gpt-6');
        },
    ],
    [
        'ollama :cloud tag default (local daemon path) → overridden by saved cloud',
        () => {
            assert.equal(cloudDefaultModel('glm-5.2:cloud', saved, catalog, false), 'z-ai/glm-5.2');
        },
    ],
    [
        'ollama :cloud tag default + nothing saved → overridden by catalog',
        () => {
            assert.equal(cloudDefaultModel('glm-5.2:cloud', [], catalog, false), 'deepseek/deepseek-v4-flash');
        },
    ],
];

let failed = 0;
for (const [label, fn] of checks) {
    try {
        fn();
        console.log(`  ✓ ${label}`);
    } catch (error) {
        failed += 1;
        console.log(`  ✗ ${label}`);
        console.log(`    ${(error as Error).message}`);
    }
}
if (failed > 0) {
    console.log(`\ncloudDefaultModel: ${failed} check(s) FAILED`);
    process.exit(1);
}
console.log('\nAll cloudDefaultModel checks passed');