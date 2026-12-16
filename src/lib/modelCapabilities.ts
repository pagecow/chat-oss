// Resolve model capabilities across the two catalogs ChatOSS keeps:
// installed Ollama models use `name`, while saved OpenRouter models use `id`.
// Keeping this lookup shared prevents cloud models from being mistaken for
// capability-less local models merely because they are absent from /api/tags.

import { isCustomModelName } from './apiKeys';
import type { CloudModel } from './cloud';
import type { OllamaModel } from './ollama';

export const modelSupportsCapability = (
    modelName: string,
    capability: string,
    localModels: readonly Pick<OllamaModel, 'name' | 'capabilities'>[],
    cloudModels: readonly Pick<CloudModel, 'id' | 'capabilities'>[] = [],
): boolean => {
    // BYOK models (Settings → API Keys) expose no capability endpoint, so we can't
    // discover them. Assume a modern provider model supports thinking / tools /
    // vision — mirroring how the engines already special-case custom models for
    // thinking + tools — and let the runtime tolerate it: streamCustomChat always
    // forwards tools + reasoning, and images are sent as OpenAI image_url parts,
    // which a genuinely text-only endpoint simply ignores (or the model says it
    // can't see it). Better to offer the feature than to wrongly hide it.
    if (isCustomModelName(modelName)) return true;

    const local = localModels.find((model) => model.name === modelName);
    if (local) return local.capabilities?.includes(capability) ?? false;

    const cloud = cloudModels.find((model) => model.id === modelName);
    return cloud?.capabilities?.includes(capability) ?? false;
};
