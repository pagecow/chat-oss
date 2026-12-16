// Run: npx tsx src/lib/toolChoiceSupport.test.ts

import {
    isForcedToolChoiceLocked,
    isForcingToolChoice,
    isToolChoiceRejection,
    markForcedToolChoiceLocked,
} from './toolChoiceSupport';

let failures = 0;
const assert = (condition: boolean, message: string) => {
    if (condition) console.log(`  ✓ ${message}`);
    else {
        failures += 1;
        console.error(`  ✗ ${message}`);
    }
};

console.log('recognizes the VERBATIM provider rejections captured live (2026-08-13)');
{
    // The exact body OpenRouter returned for
    //   tools: [...client fns, openrouter:web_search, openrouter:web_fetch]
    //   tool_choice: "required"
    // on deepseek/deepseek-v4-pro-0813. This is the bug the user reported: the
    // string names the SERVER TOOL, never tool_choice, so nothing but a literal
    // match can connect it to its cause.
    const serverToolBody = JSON.stringify({
        error: { message: 'Server tool request failed', code: 400, metadata: { provider_name: null } },
    });
    assert(isToolChoiceRejection(serverToolBody), 'OpenRouter "Server tool request failed"');

    // Same model, same day, NO server tools — DeepSeek refuses the forcing itself.
    const thinkingBody = JSON.stringify({
        error: {
            message: 'Provider returned error',
            code: 400,
            metadata: { raw: '{"error":{"message":"Thinking mode does not support this tool_choice","type":"invalid_request_error"}}' },
        },
    });
    assert(isToolChoiceRejection(thinkingBody), 'DeepSeek "Thinking mode does not support this tool_choice"');
}

console.log('recognizes generic OpenAI-compatible phrasings');
{
    assert(isToolChoiceRejection('tool_choice is not supported by this endpoint'), 'tool_choice not supported');
    assert(isToolChoiceRejection('Invalid value for tool_choice'), 'invalid tool_choice');
    assert(isToolChoiceRejection("this model doesn't support this tool_choice"), 'doesn’t support this tool_choice');
}

console.log('does NOT fire on unrelated errors (a false positive would silently drop the nudge)');
{
    assert(!isToolChoiceRejection('Reasoning is mandatory for this endpoint and cannot be disabled'), 'reasoning-mandatory 400');
    assert(!isToolChoiceRejection('This model’s maximum context length is 128000 tokens'), 'context-length 400');
    assert(!isToolChoiceRejection('Rate limit exceeded'), 'rate limit');
    assert(!isToolChoiceRejection('Provider returned error'), 'bare provider error');
    assert(!isToolChoiceRejection(''), 'empty body');
    // A TOOL RESULT that merely mentions a failed server tool must not be read as
    // a rejection — tool output is echoed back inside request bodies.
    assert(!isToolChoiceRejection('the server was tolerant of the request'), 'unrelated prose');
}

console.log('only the FORCING value is ever dropped');
{
    assert(isForcingToolChoice('required'), 'required forces');
    assert(!isForcingToolChoice('auto'), 'auto does not force');
    assert(!isForcingToolChoice('none'), 'none does not force');
    assert(!isForcingToolChoice(undefined), 'absent does not force');
}

console.log('seeded + learned lock registry');
{
    assert(isForcedToolChoiceLocked('deepseek/deepseek-v4-pro-0813'), 'DeepSeek seeded as locked');
    assert(!isForcedToolChoiceLocked('anthropic/claude-opus-5'), 'unrelated model not locked');
    // No localStorage in a bare tsx process: marking must be a safe no-op, and
    // the seeds must still work (this is the headless/CI path).
    markForcedToolChoiceLocked('some/model');
    assert(!isForcedToolChoiceLocked('some/model'), 'marking is a no-op without localStorage (no crash)');
}

console.log(failures === 0 ? '\nAll toolChoiceSupport tests passed' : `\n${failures} test(s) FAILED`);
if (failures > 0) process.exit(1);
