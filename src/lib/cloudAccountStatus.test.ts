// Unit tests for normalizeAccountStatus — the plan-id normalization behind
// /api/me/status (see lib/cloud.ts). The current tiers are free/plus/max;
// legacy ids (starter/pro/ultra) are archived in Stripe but still resolvable,
// so they must MAP onto their successors (starter→plus, pro→max, ultra→max)
// instead of being dropped — a legacy subscriber must not get locked out. A
// genuinely unknown id defaults to 'free' (the safe, locked state). The BYOK
// plan was RETIRED in v1.38.0 (bring-your-own-key is free for everyone): the
// web app still reports 'byok' for its few legacy holders, and the desktop must
// treat that as a plain Free account with no BYOK device-registry state.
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
        'the retired byok plan becomes a plain Free account (no cloud gate, no renewal date)',
        () => {
            const raw = rawStatus('byok', 'none');
            raw.tier.name = 'BYOK';
            raw.tier.monthlyUsd = 3.25;
            raw.isPro = true;
            const status = normalizeAccountStatus(raw);
            assert.equal(status.plan, 'free');
            assert.equal(status.tier.id, 'free');
            assert.equal(status.tier.name, 'Free', 'the UI must never label the account "BYOK"');
            assert.equal(status.tier.monthlyUsd, 0);
            assert.equal(status.tier.usageCapUsd, null);
            assert.equal(status.tier.cloudModelGate, 'none');
            assert.equal(status.isPro, false);
            assert.equal(status.currentPeriodEnd, null, 'no "Renews …" line for a plan that no longer exists');
            assert.equal(status.cancelAtPeriodEnd, false);
            assert.equal(status.email, 'user@example.com', 'identity fields still pass through');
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
            const raw = rawStatus('plus', 'all');
            raw.tier.id = 'free' as TierId; // a stale/mismatched tier object
            const status = normalizeAccountStatus(raw);
            assert.equal(status.plan, 'plus');
            assert.equal(status.tier.id, 'plus');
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
        'a lifetime holder on a 4th device (wire plan free + byok.overLimit) is just Free, and the device payload is dropped',
        () => {
            // Exact shape of the live /api/me/status response for a lifetime-
            // unlock owner beyond the old 3-device soft lock. There is no lock
            // any more (BYOK is free for everyone), so the desktop must not carry
            // the device-registry state around at all.
            const raw = rawStatus('free', 'none') as CloudAccountStatus & { byok?: unknown };
            raw.byok = { source: null, deviceLimit: 3, overLimit: true, deviceCount: 3 };
            const status = normalizeAccountStatus(raw) as CloudAccountStatus & { byok?: unknown };
            assert.equal(status.plan, 'free');
            assert.equal(status.tier.id, 'free');
            assert.equal(status.byok, undefined, 'the BYOK device-registry payload is dropped');
        },
    ],
    [
        'a registered lifetime device and a byok subscription both normalize to Free without the byok payload',
        () => {
            for (const source of ['lifetime', 'subscription'] as const) {
                const raw = rawStatus('byok', 'none') as CloudAccountStatus & { byok?: unknown };
                raw.byok = { source, deviceLimit: source === 'lifetime' ? 3 : null, overLimit: false, deviceCount: null };
                const status = normalizeAccountStatus(raw) as CloudAccountStatus & { byok?: unknown };
                assert.equal(status.plan, 'free', `${source}: plan`);
                assert.equal(status.tier.cloudModelGate, 'none', `${source}: gate`);
                assert.equal(status.byok, undefined, `${source}: payload dropped`);
            }
        },
    ],
    [
        'a plain free payload with no byok field stays free',
        () => {
            const status = normalizeAccountStatus(rawStatus('free', 'none')) as CloudAccountStatus & { byok?: unknown };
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
