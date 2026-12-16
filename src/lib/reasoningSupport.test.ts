import assert from 'node:assert/strict';
import { isReasoningMandatoryError, isReasoningLocked } from './reasoningSupport';

// The exact shape Gemini 3.5 Flash returned through the OpenRouter proxy when
// the request carried reasoning { effort: 'none' }.
const geminiBody = JSON.stringify({
    error: {
        message: 'Reasoning is mandatory for this endpoint and cannot be disabled.',
        code: 400,
        metadata: { provider_name: null },
    },
    user_id: 'user_123',
});

assert.equal(isReasoningMandatoryError(geminiBody), true);
assert.equal(isReasoningMandatoryError('Reasoning must be enabled for this model'), true);
assert.equal(isReasoningMandatoryError('thinking cannot be disabled on gemini-3.5-flash'), true);
assert.equal(isReasoningMandatoryError('Disabling reasoning is not supported for this model'), true);

// Must NOT match unrelated failures — a retry there would just duplicate the request.
assert.equal(isReasoningMandatoryError('model is temporarily overloaded, please retry shortly'), false);
assert.equal(isReasoningMandatoryError('context length exceeded'), false);
assert.equal(isReasoningMandatoryError('Provider returned error'), false);
assert.equal(isReasoningMandatoryError(''), false);

// Seeded thinking-locked models (learned entries need localStorage, absent here).
assert.equal(isReasoningLocked('google/gemini-3.5-flash'), true);
assert.equal(isReasoningLocked('google/gemini-3.5-pro'), true);
assert.equal(isReasoningLocked('gpt-oss:20b'), true);
assert.equal(isReasoningLocked('qwen3:8b'), false);
assert.equal(isReasoningLocked('moonshotai/kimi-k2.7-code'), false);

console.log('reasoningSupport tests passed');
