// Run: npx tsx src/lib/approvalsSettle.test.ts
//
// Locks the SETTLE GUARANTEE of requestApproval: an unanswered permission
// prompt must resolve 'denied' after the timeout instead of hanging the
// caller's promise forever (the "tool chip stuck running 6m 05s" bug from
// docs/agent-orchestration-apis-plan.md). The timeout denial is NOT persisted
// — the user never said no, so a retry prompts again.
//
// The module under test imports react + desktop (tauri), which load cleanly
// under tsx; no bridge calls are made because the test never answers the
// prompt (the timeout path is pure JS).

import assert from 'node:assert/strict';
import { requestApproval } from './approvals';

let failures = 0;
const ok = (cond: unknown, msg: string) => {
    try {
        assert.ok(cond, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};
const eq = (actual: unknown, expected: unknown, msg: string) => {
    try {
        assert.equal(actual, expected, msg);
    } catch (err) {
        failures += 1;
        console.error(`  ✗ ${msg}`);
        console.error('    ' + (err as Error).message);
    }
};

const run = async () => {
    console.log('requestApproval — an unanswered prompt settles as denied after the timeout');
    {
        const started = Date.now();
        const decision = await requestApproval({
            appId: 'com.example.settletest',
            appName: 'Settle Test',
            capability: 'terminal',
            scope: 'settle-test-cmd',
            what: 'Run command: settle-test-cmd',
            why: 'Test the settle guarantee.',
            timeoutMs: 100,
        });
        const elapsed = Date.now() - started;
        eq(decision, 'denied', 'the caller gets a decision, not a hang');
        ok(elapsed >= 90 && elapsed < 2000, `it settled near the timeout (${elapsed}ms), not instantly and not never`);
    }

    console.log('requestApproval — a timeout denial is not persisted (a retry prompts again)');
    {
        // Same app × capability × scope: if the timeout had persisted a denial,
        // this second call would resolve instantly from the cache. It must
        // instead enqueue a fresh prompt (which we again let time out).
        const started = Date.now();
        const decision = await requestApproval({
            appId: 'com.example.settletest',
            appName: 'Settle Test',
            capability: 'terminal',
            scope: 'settle-test-cmd',
            what: 'Run command: settle-test-cmd',
            why: 'Test the settle guarantee.',
            timeoutMs: 100,
        });
        const elapsed = Date.now() - started;
        eq(decision, 'denied', 'the retry settles the same way');
        ok(elapsed >= 90, `the retry waited for a fresh prompt (${elapsed}ms) — the denial was not cached`);
    }

    if (failures > 0) {
        console.error(`\n${failures} assertion(s) failed.`);
        process.exit(1);
    }
    console.log('\nAll approvalsSettle tests passed.');
};

void run();
