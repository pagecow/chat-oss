// Pure decision behind the Code app's "no model installed" empty-state message —
// the same message Chat shows when Ollama is running but has no models
// ("Download a model to get started").
//
// The message must NEVER appear for a paying cloud user: their models come from
// the cloud, not the local daemon, and they must not be pushed toward installing
// a local Ollama model. The same applies to anyone already on a cloud (OpenRouter
// vendor/model) or BYOK (userkey::) model — those run without the local daemon at
// all. This mirrors ChatPanel's needsNoOllama gate
// (paidCloudUser || isCustomModelName(modelName)), extended with isCloudModel so
// a cloud model in use also suppresses the message.
//
// Everything here is synchronous and dependency-free so it can be unit-tested
// with plain node:assert (see noModelGate.test.ts).

export interface NoModelGateInput {
    // At least one local Ollama model is installed (models.length > 0).
    hasOllamaModel: boolean;
    // A cloud (OpenRouter vendor/model) or BYOK (userkey::) model is the active
    // model — either way the chat does not depend on the local daemon.
    hasCloudModel: boolean;
    // Signed in with a non-'none' cloud gate (lib/cloud.ts isPaidCloudUser).
    isPaidCloudUser: boolean;
}

export const shouldShowNoModelMessage = ({
    hasOllamaModel,
    hasCloudModel,
    isPaidCloudUser,
}: NoModelGateInput): boolean => {
    // A paying cloud user never sees the message, even with no local models.
    if (isPaidCloudUser) return false;
    // A local model is installed — nothing to prompt about.
    if (hasOllamaModel) return false;
    // A cloud/BYOK model is in use — the chat doesn't need the local daemon.
    if (hasCloudModel) return false;
    return true;
};
