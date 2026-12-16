// Unit tests for buildLaunchCatalog — the model list `chatoss launch` shows.
//
// This list is the whole feature: it becomes the CLI's picker AND the models
// registered in the generated opencode/codex config (so the coding CLI's status
// line and its /models browser show real ChatOSS model names instead of one
// opaque "ChatOSS model" row). Order matters — the picker must open on what the
// user is already using, then their genuinely recent models.
//
// Run: npx tsx src/lib/launchCatalog.test.ts

import assert from 'node:assert/strict';
import { buildLaunchCatalog, validateLaunchModelPin, type LaunchCatalogInput } from './launchCatalog';

const base: LaunchCatalogInput = {
    local: [{ name: 'gemma4:12b' }, { name: 'glm-5.3-flash:cloud' }, { name: 'qwen3.5:9b' }],
    cloud: [{ id: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
    custom: [{ id: 'userkey::p-1::glm-4.7', model: 'glm-4.7', providerLabel: 'My provider' }],
    recents: [],
};

const ids = (input: Partial<LaunchCatalogInput>) =>
    buildLaunchCatalog({ ...base, ...input }).map((row) => row.id);

const checks: Array<[string, () => void]> = [
    [
        'all three sources land in one list',
        () => {
            const rows = buildLaunchCatalog(base);
            assert.equal(rows.length, 5);
            assert.deepEqual(
                [...rows].map((r) => r.id).sort(),
                [
                    'anthropic/claude-sonnet-4-5',
                    'gemma4:12b',
                    'glm-5.3-flash:cloud',
                    'qwen3.5:9b',
                    'userkey::p-1::glm-4.7',
                ],
            );
        },
    ],
    [
        'provider hints distinguish local, Ollama Cloud, ChatOSS cloud, and your own key',
        () => {
            const rows = buildLaunchCatalog(base);
            const by = (id: string) => rows.find((r) => r.id === id)!;
            assert.equal(by('gemma4:12b').provider, 'Ollama');
            assert.equal(by('glm-5.3-flash:cloud').provider, 'Ollama Cloud');
            assert.equal(by('anthropic/claude-sonnet-4-5').provider, 'ChatOSS cloud');
            assert.equal(by('userkey::p-1::glm-4.7').provider, 'My provider');
        },
    ],
    [
        'the isCloud flag marks Ollama Cloud even without a :cloud suffix',
        () => {
            const rows = buildLaunchCatalog({ ...base, local: [{ name: 'weird-tag', isCloud: true }], cloud: [], custom: [] });
            assert.equal(rows[0].provider, 'Ollama Cloud');
        },
    ],
    [
        'labels: Ollama tags show as-is, cloud/custom show their display name',
        () => {
            const rows = buildLaunchCatalog(base);
            const by = (id: string) => rows.find((r) => r.id === id)!;
            assert.equal(by('gemma4:12b').label, 'gemma4:12b');
            assert.equal(by('anthropic/claude-sonnet-4-5').label, 'Claude Sonnet 4.5');
            assert.equal(by('userkey::p-1::glm-4.7').label, 'glm-4.7');
        },
    ],
    [
        'the active model sorts first so the picker opens on it',
        () => {
            assert.equal(ids({ activeModel: 'qwen3.5:9b' })[0], 'qwen3.5:9b');
            assert.equal(ids({ activeModel: 'userkey::p-1::glm-4.7' })[0], 'userkey::p-1::glm-4.7');
        },
    ],
    [
        'recents order wins over alphabetical, after the active model',
        () => {
            const order = ids({
                activeModel: 'gemma4:12b',
                recents: ['anthropic/claude-sonnet-4-5', 'qwen3.5:9b'],
            });
            assert.deepEqual(order.slice(0, 3), [
                'gemma4:12b',
                'anthropic/claude-sonnet-4-5',
                'qwen3.5:9b',
            ]);
        },
    ],
    [
        'non-recent models fall back to alphabetical by label',
        () => {
            const order = buildLaunchCatalog({ ...base, recents: [], activeModel: '' }).map((r) => r.label);
            assert.deepEqual(order, [...order].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())));
        },
    ],
    [
        'duplicate ids across sources collapse to one row (first source wins)',
        () => {
            const rows = buildLaunchCatalog({
                ...base,
                local: [{ name: 'dup:1' }],
                cloud: [{ id: 'dup:1', name: 'Should not win' }],
                custom: [],
            });
            assert.equal(rows.length, 1);
            assert.equal(rows[0].label, 'dup:1');
            assert.equal(rows[0].provider, 'Ollama');
        },
    ],
    [
        'blank and whitespace-only ids are dropped, ids are trimmed',
        () => {
            const rows = buildLaunchCatalog({
                local: [{ name: '' }, { name: '   ' }, { name: '  padded:1  ' }],
                cloud: [],
                custom: [],
                recents: [],
            });
            assert.equal(rows.length, 1);
            assert.equal(rows[0].id, 'padded:1');
        },
    ],
    [
        'a model with no name falls back to its id rather than rendering blank',
        () => {
            const rows = buildLaunchCatalog({
                local: [],
                cloud: [{ id: 'vendor/thing' }],
                custom: [],
                recents: [],
            });
            assert.equal(rows[0].label, 'vendor/thing');
        },
    ],
    [
        'empty everything is an empty list, not a crash (the CLI then keeps the old default)',
        () => {
            assert.deepEqual(buildLaunchCatalog({ local: [], cloud: [], custom: [], recents: [] }), []);
        },
    ],
    [
        'a recents entry for a model the user no longer has is ignored',
        () => {
            const order = ids({ recents: ['deleted:9b'], activeModel: '' });
            assert.equal(order.includes('deleted:9b'), false);
            assert.equal(order.length, 5);
        },
    ],
    // ── validateLaunchModelPin — the fail-fast guard for spawn-time pins ──────
    // The 2026-09-06 Opus-5 session: the orchestrator pinned `claude-opus-5`,
    // which was never in the launch catalog, and every CLI call 404'd locally
    // with a misleading "model may not exist" message. The guard refuses the
    // spawn up front and names the models that WOULD work.
    [
        'a pin inside the catalog passes',
        () => {
            const catalog = ids({});
            assert.equal(validateLaunchModelPin('gemma4:12b', catalog), null);
            assert.equal(validateLaunchModelPin('anthropic/claude-sonnet-4-5', catalog), null);
            assert.equal(validateLaunchModelPin('userkey::p-1::glm-4.7', catalog), null);
        },
    ],
    [
        'a pin outside the catalog is refused with the pin and the available models named',
        () => {
            const catalog = ids({});
            const error = validateLaunchModelPin('claude-opus-5', catalog);
            assert.ok(error, 'an unknown pin produces an error');
            assert.ok(error!.includes('claude-opus-5'), 'the error names the pin');
            assert.ok(error!.includes('gemma4:12b'), 'the error lists an available model');
            assert.ok(error!.includes('omit the model pin'), 'the error offers the escape hatch');
        },
    ],
    [
        'a blank pin and a null pin are not errors (the launcher picks)',
        () => {
            const catalog = ids({});
            assert.equal(validateLaunchModelPin('', catalog), null);
            assert.equal(validateLaunchModelPin('   ', catalog), null);
            assert.equal(validateLaunchModelPin(null, catalog), null);
            assert.equal(validateLaunchModelPin(undefined, catalog), null);
        },
    ],
    [
        'an EMPTY catalog means unknown, not reject-everything — validation is skipped',
        () => {
            // A fresh app start has not loaded the model sources yet; failing a
            // legitimate spawn then would be a false failure.
            assert.equal(validateLaunchModelPin('anything:1', []), null);
        },
    ],
    [
        'the available list is capped so the error stays readable',
        () => {
            const many = Array.from({ length: 12 }, (_, i) => `model-${i}`);
            const error = validateLaunchModelPin('nope', many);
            assert.ok(error!.includes('model-0'), 'the first models are listed');
            assert.ok(error!.includes('…'), 'the list is visibly truncated');
            assert.ok(!error!.includes('model-11'), 'the tail is cut off');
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
    console.log(`\nlaunchCatalog: ${failed} check(s) FAILED`);
    process.exit(1);
}
console.log('\nAll launchCatalog checks passed');
