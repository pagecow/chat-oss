// Ollama Cloud (`:cloud` tags) and the user's own API keys (BYOK) are FREE in
// ChatOSS: no ChatOSS account, plan or "cloud gate" is consulted for either.
// (ChatOSS Cloud — the OpenRouter proxy at chatoss.ai — is the only paid path
// and keeps its gate.) This file pins that so a future "helpful" re-gate fails.
//
// Run: npx tsx src/lib/freeOllamaCloudByok.test.ts

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { streamChat } from './ollama';
import { getCloudModelGate } from './cloud';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(path.join(here, rel), 'utf8');

let passed = 0;
const check = async (name: string, run: () => void | Promise<void>) => {
    await run();
    passed += 1;
    console.log(`  ✓ ${name}`);
};

console.log('Ollama Cloud + BYOK are free');

await check('a signed-out user (cloud gate "none") can stream an Ollama :cloud model', async () => {
    assert.equal(getCloudModelGate(), 'none', 'precondition: the user has no ChatOSS plan');
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
        calls.push(String(url));
        const body = [
            JSON.stringify({ model: 'glm-5.2:cloud', message: { role: 'assistant', content: 'hello' }, done: false }),
            JSON.stringify({ model: 'glm-5.2:cloud', message: { role: 'assistant', content: '' }, done: true }),
            '',
        ].join('\n');
        return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
    }) as typeof fetch;
    try {
        let text = '';
        for await (const chunk of streamChat({ model: 'glm-5.2:cloud', messages: [{ role: 'user', content: 'hi' }] })) {
            text += chunk.content ?? '';
        }
        assert.equal(text, 'hello', 'the :cloud model streamed normally');
        assert.ok(calls.length === 1 && calls[0].endsWith('/api/chat'), `it went to the Ollama daemon, not a ChatOSS proxy (${calls.join(',')})`);
        assert.ok(!calls.some((url) => url.includes('chatoss.ai')), 'no ChatOSS backend was contacted');
    } finally {
        globalThis.fetch = realFetch;
    }
});

await check('streamChat has no ChatOSS-plan gate on the :cloud path', () => {
    const src = read('ollama.ts');
    assert.ok(!src.includes('getCloudModelGate'), 'ollama.ts no longer reads the cloud gate');
    assert.ok(!src.includes('Ollama Cloud models need a paid ChatOSS plan'), 'the upgrade error is gone');
});

await check('the model picker never locks or dims an Ollama Cloud row', () => {
    const src = read('../components/ModelSelector.tsx');
    assert.ok(!src.includes('isOllamaCloudRow'), 'no "locked Ollama row" predicate');
    assert.ok(!src.includes('lockedOllamaCloud'), 'no locked Ollama Cloud group');
    const rowStart = src.indexOf('model.isCloud || isOllamaCloudModel(model.name)');
    assert.ok(rowStart !== -1, 'the Ollama Cloud row branch exists');
    const row = src.slice(rowStart, src.indexOf("row-cloud", rowStart));
    assert.ok(!row.includes('canRunCloud'), 'the row does not depend on canRunCloud');
    assert.ok(!row.includes('Upgrade'), 'the row has no Upgrade action');
    assert.ok(row.includes('onClick={() => handleSelect(model.name)}'), 'the row is always selectable');
});

await check('Settings → API Keys is open to everyone (no plan / sign-in lock)', () => {
    const src = read('../components/SettingsModal.tsx');
    const start = src.indexOf('const renderApiKeys = () => {');
    assert.ok(start !== -1, 'renderApiKeys exists');
    const body = src.slice(start, start + 6000);
    assert.ok(!body.includes('isPaid'), 'no isPaid gate');
    assert.ok(!body.includes('is a paid feature'), 'no "paid feature" lock screen');
    assert.ok(!body.includes('!cloudStatus'), 'no signed-out lock screen');
    assert.ok(body.includes('Ollama API key'), 'the Ollama key field renders');
    assert.ok(body.includes('OpenAI-Compatible API Keys'), 'the BYOK provider section renders');
});

await check('chat-API apps see Ollama Cloud models as available', () => {
    const src = read('../App.tsx');
    assert.ok(src.includes('const available = true;'), 'local/Ollama-cloud models are always available to apps');
    assert.ok(!src.includes("'Cloud models need a paid ChatOSS plan.' }),\n                    ...(localEffort"), 'no unavailableReason on the local list');
});

await check('ChatOSS Cloud (the OpenRouter proxy) is still gated', () => {
    const src = read('../components/ModelSelector.tsx');
    assert.ok(src.includes("const canRunCloud = cloudSignedIn && cloudGate !== 'none';"), 'ChatOSS Cloud still needs a plan');
    assert.ok(src.includes('const showLockedCloud = cloudEnabled && !canRunCloud && isCloudConfigured();'), 'locked group kept');
});

console.log(`\nAll ${passed} free Ollama Cloud / BYOK checks passed.`);
