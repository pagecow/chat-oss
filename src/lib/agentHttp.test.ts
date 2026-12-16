// Unit tests for the pure request/response shaping behind agent_http_request —
// argument validation, method normalization, redaction, and result formatting.
//
// Run: npx tsx src/lib/agentHttp.test.ts

import {
    formatAgentHttpResult,
    looksSecretHeader,
    redactSecretsIn,
    runAgentHttpRequest,
    AGENT_HTTP_MAX_RESULT_CHARS,
    type AgentHttpTransport,
} from './agentHttp';

let failures = 0;
const assert = (condition: boolean, message: string) => {
    if (condition) console.log(`  ✓ ${message}`);
    else {
        failures += 1;
        console.error(`  ✗ ${message}`);
    }
};
const includes = (haystack: string, needle: string, message: string) =>
    assert(haystack.includes(needle), `${message} (in ${JSON.stringify(haystack.slice(0, 160))})`);

console.log('redactSecretsIn — the values go, the keys and shape stay');
{
    const body = JSON.stringify({
        error: 'bad request',
        key: 'sk-live-123',
        "api_key": 'sk-live-456',
        headers: { authorization: 'Bearer tok-789' },
        nested: { secret: 'hunter2' },
        fine: 'this is just prose',
    });
    const { text, redactions } = redactSecretsIn(body);
    includes(text, '"error":"bad request"', 'non-secret fields survive');
    includes(text, '"key"', 'the key name survives');
    assert(!text.includes('sk-live-123'), 'bare key value redacted');
    assert(!text.includes('sk-live-456'), 'api_key value redacted');
    assert(!text.includes('tok-789'), 'bearer value redacted');
    assert(!text.includes('hunter2'), 'nested secret value redacted');
    includes(text, 'this is just prose', 'prose is untouched');
    assert(redactions === 4, 'all four secrets counted');
}

console.log('looksSecretHeader — credential-shaped headers are flagged');
{
    assert(looksSecretHeader('Authorization', 'Bearer x'), 'Authorization');
    assert(looksSecretHeader('x-api-key', 'k'), 'x-api-key');
    assert(looksSecretHeader('Cookie', 'sid=1'), 'Cookie');
    assert(!looksSecretHeader('Content-Type', 'application/json'), 'Content-Type is not a secret');
    assert(!looksSecretHeader('Accept', 'application/json'), 'Accept is not a secret');
    assert(!looksSecretHeader('', ''), 'empty pair is not a secret');
}

console.log('runAgentHttpRequest — method normalization + the non-2xx answer');
{
    const transport: AgentHttpTransport = {
        get: async () => ({ status: 200, headers: {}, body: 'got' }),
        request: async (req) => ({
            status: 400,
            headers: { 'content-type': 'application/json' },
            body: `you sent method=${req.method} body=${req.body ?? ''}`,
        }),
    };
    const post = await runAgentHttpRequest(
        { url: 'https://x.dev/v1', method: 'post', body: '{"a":1}', headers: { 'Content-Type': 'application/json' } },
        transport,
    );
    assert(post.status === 400, 'the real status comes back — a 400 is an ANSWER, not a throw');
    includes(post.body, 'method=POST', 'the method was normalized to uppercase');
    includes(post.body, 'body={"a":1}', 'the body was sent verbatim');
    includes(post.redactedBody, 'you sent', 'the model-facing body is the redacted one');

    const bogus = await runAgentHttpRequest({ url: 'https://x.dev/v1', method: 'CONNECT' }, transport);
    assert(bogus.status === 200, 'an unknown method falls back to a plain GET (the GET transport ran)');
}

console.log('runAgentHttpRequest — response bodies are capped');
{
    const big = 'x'.repeat(AGENT_HTTP_MAX_RESULT_CHARS + 5000);
    const transport: AgentHttpTransport = {
        get: async () => ({ status: 200, headers: {}, body: big }),
        request: async () => ({ status: 200, headers: {}, body: big }),
    };
    const result = await runAgentHttpRequest({ url: 'https://x.dev' }, transport);
    assert(result.redactedBody.length < AGENT_HTTP_MAX_RESULT_CHARS + 200, 'the cap holds');
    includes(result.redactedBody, 'truncated', 'the truncation marker is present');
}

console.log('runAgentHttpRequest — missing url throws (the handler catches it)');
{
    const transport: AgentHttpTransport = { get: async () => ({ status: 200, headers: {}, body: '' }), request: async () => ({ status: 200, headers: {}, body: '' }) };
    let threw = false;
    try {
        await runAgentHttpRequest({}, transport);
    } catch {
        threw = true;
    }
    assert(threw, 'an empty url is an argument error');
}

console.log('formatAgentHttpResult — the model-facing shape');
{
    const formatted = formatAgentHttpResult(
        { status: 400, headers: {}, body: 'raw', redactedBody: '{"error":"Server tool request failed"}', redactions: 1 },
        'POST',
        'https://openrouter.ai/api/v1/chat/completions',
    );
    includes(formatted, 'HTTP 400 POST https://openrouter.ai/api/v1/chat/completions', 'leads with status + method + url');
    includes(formatted, 'Server tool request failed', 'the provider text reaches the model verbatim');
    const empty = formatAgentHttpResult({ status: 204, headers: {}, body: '', redactedBody: '', redactions: 0 }, 'GET', 'https://x.dev');
    assert(empty === 'HTTP 204 GET https://x.dev', 'an empty body formats to just the head line');
}

console.log(failures === 0 ? '\nAll agentHttp tests passed' : `\n${failures} test(s) FAILED`);
if (failures > 0) process.exit(1);
