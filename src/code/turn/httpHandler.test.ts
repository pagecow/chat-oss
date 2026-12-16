// Unit tests for the agent's raw HTTP request tool (agent_http_request) —
// the reach that lets a provider/API bug be REPRODUCED instead of guessed at
// from error strings. Locks the gate (plain GET vs approval), the sub-agent
// auto-deny, read-only blocking, and the secret redaction that keeps
// credentials out of conversation history.
//
// Run: npx tsx src/code/turn/httpHandler.test.ts

import { handleAgentHttpRequest, type HttpToolContext } from './httpHandler';
import type { AgentHttpTransport } from '../../lib/agentHttp';
import { createAsserts, expectOneResult, makeContext, type FakeContextOptions } from './testContext';

const { assert, eq, includes, done } = createAsserts();

interface HttpWiring {
    transport?: AgentHttpTransport;
    currentMode?: 'agent' | 'auto' | 'plan' | 'ask' | 'orchestrate';
    get?: { status: number; headers: Record<string, string>; body: string };
}

const build = (options: FakeContextOptions, wiring: HttpWiring = {}) => {
    const { ctx, rec } = makeContext(options);
    const calls: string[] = [];
    const transport: AgentHttpTransport =
        wiring.transport ??
        ({
            get: async (url) => {
                calls.push(`GET ${url}`);
                return wiring.get ?? { status: 200, headers: {}, body: '{"ok":true}' };
            },
            request: async (req) => {
                calls.push(`${req.method ?? 'GET'} ${req.url}`);
                return wiring.get ?? { status: 200, headers: {}, body: '{"ok":true}' };
            },
        } as AgentHttpTransport);
    const full: HttpToolContext = {
        ...ctx,
        httpTransport: transport,
        currentMode: () => wiring.currentMode ?? 'agent',
    };
    return { ctx: full, rec, calls };
};

console.log('a plain GET runs unasked, in every mode');
{
    const { ctx, rec, calls } = build({ toolName: 'agent_http_request', args: { url: 'https://api.x.dev/v1' } });
    eq(await handleAgentHttpRequest(ctx), 'next', 'continues');
    eq(calls.length, 1, 'the transport ran');
    eq(calls[0], 'GET https://api.x.dev/v1', 'as a plain GET');
    eq(rec.asks.length, 0, 'no approval card for a GET');
    expectOneResult(rec, 'agent_http_request', eq, 'plain GET');
    includes(rec.results[0]?.content ?? '', 'HTTP 200 GET', 'the result leads with status + method + url');
    includes(rec.results[0]?.content ?? '', '{"ok":true}', 'and carries the real body');
}
{
    const { ctx, rec } = build(
        { toolName: 'agent_http_request', args: { url: 'https://api.x.dev/v1' }, mode: 'plan', readOnly: true },
    );
    eq(await handleAgentHttpRequest(ctx), 'next', 'a GET works in read-only Plan mode');
    expectOneResult(rec, 'agent_http_request', eq, 'read-only GET');
    eq(rec.readOnlyBlocks.length, 0, 'a read never shows the switch-to-Agent banner');
}

console.log('a POST pauses on the approval card in Agent/Auto');
{
    const { ctx, rec, calls } = build(
        {
            toolName: 'agent_http_request',
            args: { url: 'https://openrouter.ai/api/v1/chat/completions', method: 'POST', body: '{"model":"x"}' },
            answers: ['Approve'],
        },
        { currentMode: 'agent' },
    );
    eq(await handleAgentHttpRequest(ctx), 'next', 'an approved POST runs');
    eq(rec.asks.length, 1, 'the card was shown');
    includes(rec.asks[0]?.question ?? '', 'POST', 'naming the method');
    includes(rec.asks[0]?.question ?? '', 'openrouter.ai', 'naming the host');
    eq(calls.length, 1, 'the request went out after approval');
    eq(rec.setRunningCalls, 1, "'running' is restored");
}
{
    const { ctx, rec, calls } = build(
        {
            toolName: 'agent_http_request',
            args: { url: 'https://x.dev', method: 'DELETE' },
            answers: ['Deny'],
        },
        { currentMode: 'agent' },
    );
    eq(await handleAgentHttpRequest(ctx), 'next', 'a denial is recoverable');
    eq(calls.length, 0, 'nothing was sent');
    includes(rec.results[0]?.content ?? '', 'declined', 'the model is told');
    eq(rec.setRunningCalls, 1, "'running' is restored on a denial too");
}

console.log('read-only blocks mutating HTTP with the standard refusal');
{
    const { ctx, rec, calls } = build(
        { toolName: 'agent_http_request', args: { url: 'https://x.dev', method: 'POST', body: 'x' }, mode: 'ask', readOnly: true },
    );
    eq(await handleAgentHttpRequest(ctx), 'next', 'refused, turn continues');
    eq(calls.length, 0, 'nothing was sent');
    includes(rec.results[0]?.content ?? '', 'only GET is allowed', 'the refusal says why');
    eq(rec.readOnlyBlocks.length, 0, 'no switch-to-Agent banner for a blocked HTTP call');
}

console.log('a sub-agent auto-denies mutating HTTP (nobody to approve)');
{
    const { ctx, rec, calls } = build(
        { toolName: 'agent_http_request', args: { url: 'https://x.dev', method: 'POST' }, isSubagent: true },
        { currentMode: 'auto' },
    );
    eq(await handleAgentHttpRequest(ctx), 'next', 'recoverable');
    eq(calls.length, 0, 'nothing was sent');
    eq(rec.asks.length, 0, 'never parked at awaiting');
    includes(rec.results[0]?.content ?? '', 'nobody to approve', 'the refusal names the sub-agent rule');
}

console.log('response secrets are redacted before the result is recorded');
{
    // A provider error body that echoes the offending request — the exact shape
    // that makes raw error passthrough dangerous. The key VALUE must never reach
    // history, the key NAME may.
    const echo = JSON.stringify({
        error: 'bad request',
        request: { headers: { authorization: 'Bearer sk-live-1234567890abcdef' } },
        key: 'sk-deadbeef',
    });
    const { ctx, rec } = build(
        { toolName: 'agent_http_request', args: { url: 'https://api.x.dev/v1' } },
        { get: { status: 400, headers: {}, body: echo } },
    );
    eq(await handleAgentHttpRequest(ctx), 'next', 'a 400 IS the experiment answer — no throw');
    const content = rec.results[0]?.content ?? '';
    includes(content, 'HTTP 400', 'the status reaches the model');
    assert(!content.includes('sk-live-1234567890abcdef'), 'the bearer value is gone');
    assert(!content.includes('sk-deadbeef'), 'the bare key value is gone');
    includes(content, 'authorization', 'the header NAME survives so the shape is readable');
    includes(rec.acc, '🔒', 'the annotation says secrets were redacted');
}

console.log('a failed send is a recoverable tool error');
{
    const throwing: AgentHttpTransport = {
        get: () => Promise.reject(new Error('Could not reach the cloud service: DNS')),
        request: () => Promise.reject(new Error('Could not reach the cloud service: DNS')),
    };
    const { ctx, rec } = build({ toolName: 'agent_http_request', args: { url: 'https://x.dev' } }, { transport: throwing });
    eq(await handleAgentHttpRequest(ctx), 'next', 'recoverable');
    expectOneResult(rec, 'agent_http_request', eq, 'throwing transport');
    includes(rec.results[0]?.content ?? '', 'DNS', 'the cause reaches the model');
    assert(
        rec.patches.some((p) => 'runningTool' in p && p.runningTool === undefined),
        'the spinner clears on the throw path',
    );
}

console.log('missing url refuses cleanly');
{
    const { ctx, rec, calls } = build({ toolName: 'agent_http_request', args: {} });
    eq(await handleAgentHttpRequest(ctx), 'next', 'recoverable');
    eq(calls.length, 0, 'nothing ran');
    includes(rec.results[0]?.content ?? '', 'needs a "url"', 'says what is missing');
}

done('httpHandler');
