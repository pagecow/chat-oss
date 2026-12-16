// Unit tests for the Code app's "no model installed" message gate.
//
// Run: npx tsx src/code/noModelGate.test.ts
//
// Locks the rule that a PAYING cloud user never sees the "Download a model to
// get started" message (their models come from the cloud, not the local
// daemon), and that a cloud/BYOK model in use suppresses it too — the same
// gating ChatPanel applies via needsNoOllama.

import { shouldShowNoModelMessage } from './noModelGate';

let failures = 0;
const assert = (cond: boolean, label: string) => {
    if (cond) {
        console.log(`  ✓ ${label}`);
    } else {
        failures += 1;
        console.error(`  ✗ ${label}`);
    }
};
const eq = (actual: unknown, expected: unknown, label: string) =>
    assert(
        actual === expected,
        `${label} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`,
    );

console.log('shouldShowNoModelMessage — the message shows only for a local user with no model at all');
{
    // Fresh local user: Ollama running, zero models, no cloud model, not paid.
    eq(
        shouldShowNoModelMessage({ hasOllamaModel: false, hasCloudModel: false, isPaidCloudUser: false }),
        true,
        'shows for a local user with no Ollama model and no cloud model',
    );

    // A local Ollama model is installed — nothing to prompt about.
    eq(
        shouldShowNoModelMessage({ hasOllamaModel: true, hasCloudModel: false, isPaidCloudUser: false }),
        false,
        'hidden when a local Ollama model is installed',
    );

    // 🔴 The core rule: a paying cloud user never sees the message, even with
    // no local models and no cloud model in use yet.
    eq(
        shouldShowNoModelMessage({ hasOllamaModel: false, hasCloudModel: false, isPaidCloudUser: true }),
        false,
        'hidden for a paying cloud user with no local models',
    );

    // A cloud (OpenRouter) model is in use — the chat doesn't need the daemon.
    eq(
        shouldShowNoModelMessage({ hasOllamaModel: false, hasCloudModel: true, isPaidCloudUser: false }),
        false,
        'hidden when a cloud model is in use',
    );

    // A BYOK (userkey::) model is in use — same rule (mirrors ChatPanel's
    // isCustomModelName branch of needsNoOllama).
    eq(
        shouldShowNoModelMessage({ hasOllamaModel: false, hasCloudModel: true, isPaidCloudUser: false }),
        false,
        'hidden when a BYOK model is in use (hasCloudModel covers it)',
    );

    // Every combination of a suppressing signal stays hidden.
    eq(
        shouldShowNoModelMessage({ hasOllamaModel: true, hasCloudModel: true, isPaidCloudUser: true }),
        false,
        'hidden when all three signals are present',
    );
    eq(
        shouldShowNoModelMessage({ hasOllamaModel: true, hasCloudModel: false, isPaidCloudUser: true }),
        false,
        'hidden for a paid cloud user who also has local models',
    );
    eq(
        shouldShowNoModelMessage({ hasOllamaModel: true, hasCloudModel: true, isPaidCloudUser: false }),
        false,
        'hidden when a cloud model is in use alongside local models',
    );
}

if (failures > 0) {
    console.error(`\nnoModelGate: ${failures} assertion(s) FAILED`);
    process.exit(1);
}
console.log('\nnoModelGate: all assertions passed');
