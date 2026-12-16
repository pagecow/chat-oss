// Run: npx tsx src/lib/cloudErrors.test.ts

import {
    extractCloudErrorMessage,
    parseCloudProxyError,
    cloudProxyErrorMarkdown,
} from './cloudErrors';

let failures = 0;
const assert = (condition: boolean, message: string) => {
    if (condition) console.log(`  ✓ ${message}`);
    else {
        failures += 1;
        console.error(`  ✗ ${message}`);
    }
};

const jsonResponse = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

console.log('extractCloudErrorMessage never renders a non-string');
{
    // Raw OpenRouter shape — error is an OBJECT (the "[object Object]" bug).
    const raw = { error: { message: 'Provider returned error', code: 429 } };
    assert(extractCloudErrorMessage(raw) === 'Provider returned error', 'nested error.message extracted');
    assert(extractCloudErrorMessage({ message: 'plain' }) === 'plain', 'message string wins');
    assert(extractCloudErrorMessage({ error: 'stringy' }) === 'stringy', 'error string works');
    assert(extractCloudErrorMessage({ error: { code: 500 } }) === '', 'object with no message → empty, not [object Object]');
    assert(extractCloudErrorMessage('nope') === '', 'non-object body → empty');
    assert(extractCloudErrorMessage(null) === '', 'null body → empty');
}

console.log('parseCloudProxyError: transient upstream 429 (the kimi-k3 incident)');
{
    // What the OLD server forwarded raw from OpenRouter during the incident.
    const info = await parseCloudProxyError(
        jsonResponse(429, { error: { message: 'Provider returned error', code: 429 } }),
    );
    assert(info !== null, 'parsed');
    assert(info!.message === 'Provider returned error', `message is the provider string (got "${info!.message}")`);
    assert(info!.upgrade === false, 'NO upgrade nudge without an explicit upgrade: true');
    assert(!cloudProxyErrorMarkdown(info!).includes('Upgrade your plan'), 'markdown has no upsell');
}

console.log('parseCloudProxyError: real usage-cap rejection from the guard');
{
    const info = await parseCloudProxyError(
        jsonResponse(429, {
            error: 'Usage cap reached',
            message: 'You’ve reached your monthly cloud budget on the Pro plan.',
            upgrade: true,
            spent: 36.2,
            cap: 36,
        }),
    );
    assert(info!.upgrade === true, 'explicit upgrade: true honored');
    assert(info!.spent === 36.2 && info!.cap === 36, 'spent/cap pass through');
    assert(cloudProxyErrorMarkdown(info!).includes('Upgrade your plan'), 'markdown keeps the upsell');
}

console.log('parseCloudProxyError: guard 401 (no upgrade flag)');
{
    const info = await parseCloudProxyError(
        jsonResponse(401, { error: 'Unauthorized', message: 'Invalid or expired token.' }),
    );
    assert(info!.message === 'Invalid or expired token.', 'guard message used');
    assert(info!.upgrade === false, 'no upsell on auth errors');
}

console.log('parseCloudProxyError: unparseable bodies fall back to status defaults');
{
    const nonJson = await parseCloudProxyError(new Response('Bad gateway', { status: 402 }));
    assert(nonJson!.message.includes('subscription'), '402 default message');
    assert(nonJson!.upgrade === false, 'no upsell without explicit flag');
    const objectOnly = await parseCloudProxyError(jsonResponse(429, { error: { code: 429 } }));
    assert(
        objectOnly!.message === 'You’ve reached your monthly cloud usage cap. Upgrade for more usage.',
        'message-less object body → status default, never [object Object]',
    );
    assert(!objectOnly!.message.includes('[object'), 'no object leak');
    const other = await parseCloudProxyError(new Response('{}', { status: 500 }));
    assert(other === null, 'non-guard status → null (generic path)');
}

console.log('parseCloudProxyError: non-numeric spent/cap are dropped');
{
    const info = await parseCloudProxyError(
        jsonResponse(429, { message: 'capped', upgrade: true, spent: 'lots', cap: null }),
    );
    assert(info!.spent === undefined && info!.cap === undefined, 'bad spent/cap types → undefined');
}

if (failures > 0) {
    console.error(`\n${failures} failure(s)`);
    process.exit(1);
}
console.log('\nAll cloudErrors tests pass.');
