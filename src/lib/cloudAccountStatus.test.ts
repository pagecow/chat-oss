// Unit tests for normalizeAccountStatus — the plan-id normalization behind
// /api/me/status (see lib/cloud.ts). The current tiers are free/plus/max/byok;
// legacy ids (starter/pro/ultra) are archived in Stripe but still resolvable,
// so they must MAP onto their successors (starter→plus, pro→max, ultra→max)
// instead of being dropped — a legacy subscriber must not get locked out. A
// genuinely unknown id defaults to 'free' (the safe, locked state).
//
// Run: npx tsx src/lib/cloudAccountStatus.test.ts

import assert from 'node:assert/strict';
import { normalizeAccountStatus, type CloudAccountStatus, type CloudModelGate, type TierId } from './cloud';

// A raw /api/me/status payload. `plan` is cast because the wire payload is
// untyped JSON — a legacy/unknown id arriving from the server is exactly the
// case under test.
const rawStatus = (plan: string, gate: CloudModelGate = 'all'): CloudAccountStatus =>
    ({
        email: 'user@example.com',
        plan: plan as TierId,
        tier: { id: plan as TierId, name: 'Test', monthlyUsd: 0, usageCapUsd: 10, cloudModelGate: gate },
        isPro: false,
        currentPeriodEnd: '2026-10-01T00:00:00.000Z',
        cancelAtPeriodEnd: false,
        status: 'active',
        usageSpendUsd: 3.5,
        usageCapUsd: 10,
        usageRemainingUsd: 6.5,
    }) as CloudAccountStatus;

const checks: Array<[string, () => void]> = [
    [
        'current ids pass through unchanged: free',
        () => {
            assert.equal(normalizeAccountStatus(rawStatus('free', 'none')).plan, 'free');
        },
    ],
    [
        'current ids pass through unchanged: plus',
        () => {
            assert.equal(normalizeAccountStatus(rawStatus('plus')).plan, 'plus');
        },
    ],
    [
        'current ids pass through unchanged: max',
        () => {
            assert.equal(normalizeAccountStatus(rawStatus('max')).plan, 'max');
        },
    ],
    [
        'current ids pass through unchanged: byok (gate none preserved)',
        () => {
            const status = normalizeAccountStatus(rawStatus('byok', 'none'));
            assert.equal(status.plan, 'byok');
            assert.equal(status.tier.id, 'byok');
            assert.equal(status.tier.cloudModelGate, 'none');
        },
    ],
    [
        'legacy starter maps to plus (no lockout)',
        () => {
            const status = normalizeAccountStatus(rawStatus('starter', 'low'));
            assert.equal(status.plan, 'plus');
            assert.equal(status.tier.id, 'plus');
            // The gate the server sent is preserved — only the id is remapped.
            assert.equal(status.tier.cloudModelGate, 'low');
        },
    ],
    [
        'legacy pro maps to max (no lockout)',
        () => {
            const status = normalizeAccountStatus(rawStatus('pro'));
            assert.equal(status.plan, 'max');
            assert.equal(status.tier.id, 'max');
        },
    ],
    [
        'legacy ultra maps to max (no lockout)',
        () => {
            const status = normalizeAccountStatus(rawStatus('ultra'));
            assert.equal(status.plan, 'max');
            assert.equal(status.tier.id, 'max');
        },
    ],
    [
        'unknown plan id defaults to free (the locked state)',
        () => {
            const status = normalizeAccountStatus(rawStatus('enterprise'));
            assert.equal(status.plan, 'free');
            assert.equal(status.tier.id, 'free');
        },
    ],
    [
        'tier.id is rewritten to the normalized plan even when the server tier disagrees',
        () => {
            const raw = rawStatus('byok', 'none');
            raw.tier.id = 'free' as TierId; // a stale/mismatched tier object
            const status = normalizeAccountStatus(raw);
            assert.equal(status.plan, 'byok');
            assert.equal(status.tier.id, 'byok');
        },
    ],
    [
        'a missing tier object falls back to gate none (free-safe)',
        () => {
            const raw = rawStatus('plus');
            delete (raw as { tier?: unknown }).tier;
            const status = normalizeAccountStatus(raw);
            assert.equal(status.plan, 'plus');
            assert.equal(status.tier.cloudModelGate, 'none');
        },
    ],
    [
        'unrelated fields pass through untouched',
        () => {
            const status = normalizeAccountStatus(rawStatus('max'));
            assert.equal(status.email, 'user@example.com');
            assert.equal(status.usageSpendUsd, 3.5);
            assert.equal(status.usageCapUsd, 10);
            assert.equal(status.currentPeriodEnd, '2026-10-01T00:00:00.000Z');
        },
    ],
    [
        'byok lifetime device-limit lock passes through verbatim (the 4th-device wire payload)',
        () => {
            // Exact shape of the live /api/me/status response for a lifetime-
            // unlock owner whose device is beyond the 3-device soft lock
            // (web-side commit bdead77): plan stays 'free' — the locked state —
            // and byok.overLimit + deviceCount explain WHY, so Settings can show
            // the device-limit message instead of a bare Free view.
            const raw = rawStatus('free', 'none');
            raw.byok = { source: null, deviceLimit: 3, overLimit: true, deviceCount: 3 };
            const status = normalizeAccountStatus(raw);
            assert.equal(status.plan, 'free');
            assert.equal(status.tier.id, 'free');
            assert.deepEqual(status.byok, { source: null, deviceLimit: 3, overLimit: true, deviceCount: 3 });
        },
    ],
    [
        'a registered lifetime device reports byok source lifetime (plan byok, no over-limit)',
        () => {
            const raw = rawStatus('byok', 'none');
            raw.byok = { source: 'lifetime', deviceLimit: 3, overLimit: false, deviceCount: null };
            const status = normalizeAccountStatus(raw);
            assert.equal(status.plan, 'byok');
            assert.deepEqual(status.byok, { source: 'lifetime', deviceLimit: 3, overLimit: false, deviceCount: null });
        },
    ],
    [
        'a byok subscription carries source subscription and no device limit',
        () => {
            const raw = rawStatus('byok', 'none');
            raw.byok = { source: 'subscription', deviceLimit: null, overLimit: false, deviceCount: null };
            const status = normalizeAccountStatus(raw);
            assert.equal(status.plan, 'byok');
            assert.deepEqual(
                status.byok,
                { source: 'subscription', deviceLimit: null, overLimit: false, deviceCount: null },
            );
        },
    ],
    [
        'a plain free payload with no byok field stays free with byok undefined',
        () => {
            // Older web builds (before the byok field existed) send no byok
            // object at all — the desktop must treat that as a normal Free
            // account, not an over-limit device.
            const status = normalizeAccountStatus(rawStatus('free', 'none'));
            assert.equal(status.plan, 'free');
            assert.equal(status.byok, undefined);
        },
    ],
];

let failed = 0;
for (const [name, check] of checks) {
    try {
        check();
        console.log(`ok - ${name}`);
    } catch (error) {
        failed += 1;
        console.error(`FAIL - ${name}`);
        console.error(error);
    }
}

if (failed > 0) {
    console.error(`\n${failed} of ${checks.length} checks failed`);
    process.exit(1);
}
console.log(`\nAll ${checks.length} checks passed`);
