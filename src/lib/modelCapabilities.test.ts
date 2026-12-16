import assert from 'node:assert/strict';
import { modelSupportsCapability } from './modelCapabilities';

const local = [
    { name: 'local-vision:latest', capabilities: ['vision', 'tools'] },
    { name: 'local-text:latest', capabilities: ['tools'] },
];
const cloud = [
    { id: 'moonshotai/kimi-k2.7-code', capabilities: ['vision', 'tools'] },
];

assert.equal(modelSupportsCapability('local-vision:latest', 'vision', local, cloud), true);
assert.equal(modelSupportsCapability('local-text:latest', 'vision', local, cloud), false);
assert.equal(modelSupportsCapability('moonshotai/kimi-k2.7-code', 'vision', local, cloud), true);
assert.equal(modelSupportsCapability('unknown/model', 'vision', local, cloud), false);
// BYOK (userkey::) models are assumed capable — their endpoint exposes no
// capability API, so we offer thinking/tools/vision and let the runtime tolerate
// a model that doesn't actually support one.
assert.equal(modelSupportsCapability('userkey::p-1::kimi-k3', 'vision', local, cloud), true);
assert.equal(modelSupportsCapability('userkey::p-1::kimi-k3', 'tools', local, cloud), true);
assert.equal(modelSupportsCapability('userkey::p-1::kimi-k3', 'thinking', local, cloud), true);

console.log('modelCapabilities tests passed');
