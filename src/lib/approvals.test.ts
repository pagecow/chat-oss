// Unit tests for the pending-approval observability surface exposed to .aip
// apps: listPendingApprovals / subscribePendingApprovals / filterApprovalsForApp.
//
// requestApproval is the real enqueue path; the ONLY programmatic resolution is
// the settle-timeout (the grant path runs through the modal UI, which a unit
// test can't drive), so "resolve it" below uses a short timeoutMs — after the
// promise settles, the queue must have emptied exactly as it would when the
// user answers the prompt.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    requestApproval,
    listPendingApprovals,
    subscribePendingApprovals,
    subscribeAppPendingApprovals,
    releaseAppApprovalListeners,
    countAppApprovalListeners,
    filterApprovalsForApp,
} from './approvals';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const test = async (): Promise<void> => {
    // ── enqueue for app X → the snapshot exposes it, resolve stripped ──────
    let fired = 0;
    const unsub = subscribePendingApprovals(() => {
        fired += 1;
    });

    const before = Date.now();
    const pendingX = requestApproval({
        appId: 'app-x',
        appName: 'App X',
        capability: 'terminal',
        what: 'run git status',
        why: 'test fixture',
        timeoutMs: 200,
    });
    // requestApproval awaits its (instant, bridgeless) cache load before
    // enqueueing — give the microtask a tick so the prompt is in the queue.
    await sleep(0);

    let list = listPendingApprovals();
    assert.equal(list.length, 1, 'the enqueued prompt is listed');
    const entry = list[0];
    assert.equal(entry.id, 'approval-1', 'stable id');
    assert.equal(entry.appId, 'app-x');
    assert.equal(entry.appName, 'App X');
    assert.equal(entry.capability, 'terminal');
    assert.equal(entry.what, 'run git status');
    assert.equal(entry.why, 'test fixture');
    assert.ok(entry.since >= before && entry.since <= Date.now(), 'since = enqueue time');
    assert.ok(!('resolve' in entry), 'resolve function must be stripped from the snapshot');
    assert.ok(!('createdAt' in entry), 'internal createdAt field is not exposed');
    assert.ok(!('details' in entry), 'install details are not exposed');
    assert.ok(fired >= 1, 'subscribePendingApprovals fired on enqueue');

    // ── filter: app Y's prompt is invisible to app X ──────────────────────
    const pendingY = requestApproval({
        appId: 'app-y',
        appName: 'App Y',
        capability: 'terminal',
        what: 'rm -rf ~',
        why: 'test fixture',
        timeoutMs: 200,
    });
    await sleep(0);
    list = listPendingApprovals();
    assert.equal(list.length, 2, 'both prompts pending');

    const forX = filterApprovalsForApp(list, 'app-x');
    assert.equal(forX.length, 1, "app X's filter keeps exactly its own prompt");
    assert.equal(forX[0].appId, 'app-x');
    assert.ok(!forX.some((a) => a.appId === 'app-y'), "app Y's prompt must not leak into app X's filter");

    // Pure-helper check: works on any snapshot-shaped list (no module state).
    const synthetic = [
        { id: 'a1', appId: 'app-x', appName: 'App X', capability: 'terminal', what: 'w', why: 'y', since: 1 },
        { id: 'a2', appId: 'app-z', appName: 'App Z', capability: 'terminal', what: 'w', why: 'y', since: 2 },
    ];
    const syntheticX = filterApprovalsForApp(synthetic, 'app-x');
    assert.equal(syntheticX.length, 1);
    assert.equal(syntheticX[0].id, 'a1');

    // ── resolve → the prompt disappears from the snapshot + subscribers fire ─
    const decisions = await Promise.all([pendingX, pendingY]);
    assert.deepEqual(decisions, ['denied', 'denied'], 'settle-timeout resolves denied (unpersisted)');
    await sleep(50); // let the settle-timeout handlers finish
    assert.equal(listPendingApprovals().length, 0, 'queue is empty once every prompt is resolved');
    assert.ok(fired >= 3, 'subscribers fired on enqueue and on resolve');

    unsub();

    // ── App-scoped listeners: owned, disposable, app-isolated, bounded ────────
    // 🔴 The leak: the bridge wired approvals.onPending straight to
    // subscribePendingApprovals and threw the unsubscribe away — one retained
    // host closure per onPending() call, per app session, forever, firing on
    // OTHER apps' prompt activity too.
    assert.equal(countAppApprovalListeners(), 0, 'no app-scoped listeners retained at the start');

    let xFired = 0;
    let yFired = 0;
    const releaseX = subscribeAppPendingApprovals('session-x-1', 'app-x', () => {
        xFired += 1;
    });
    subscribeAppPendingApprovals('session-y-1', 'app-y', () => {
        yFired += 1;
    });
    assert.equal(countAppApprovalListeners(), 2, 'both sessions retained one listener each');
    assert.equal(countAppApprovalListeners('session-x-1'), 1, 'listeners are attributable to their owner');

    // App Y gets a prompt. App X's listener must NOT fire — otherwise an app
    // learns exactly WHEN another app is prompted, even though pending() filters
    // the contents.
    const isolatedY = requestApproval({
        appId: 'app-y',
        appName: 'App Y',
        capability: 'terminal',
        what: 'curl example.com',
        why: 'test fixture',
        timeoutMs: 150,
    });
    await sleep(0);
    assert.equal(yFired, 1, "app Y's listener fired for app Y's own prompt");
    assert.equal(xFired, 0, "app X's listener must NOT fire for app Y's prompt");

    // And the read side stays isolated too: app X sees nothing of app Y's queue.
    const xView = filterApprovalsForApp(listPendingApprovals(), 'app-x');
    assert.equal(xView.length, 0, "app X sees none of app Y's pending prompts");
    const yView = filterApprovalsForApp(listPendingApprovals(), 'app-y');
    assert.equal(yView.length, 1, "app Y sees its own prompt");
    assert.equal(yView[0].appId, 'app-y');

    assert.equal(await isolatedY, 'denied');
    await sleep(50);
    assert.equal(yFired, 2, "app Y's listener fired again when its prompt resolved");
    assert.equal(xFired, 0, "app X's listener stayed silent throughout app Y's prompt lifecycle");

    // Teardown by owner — the API the bridge must call at session dispose,
    // because it cannot marshal an unsubscribe function back across the iframe.
    assert.equal(releaseAppApprovalListeners('session-y-1'), 1, 'release reports what it dropped');
    assert.equal(releaseAppApprovalListeners('session-y-1'), 0, 'release is idempotent');
    const afterRelease = requestApproval({
        appId: 'app-y',
        appName: 'App Y',
        capability: 'terminal',
        what: 'curl example.com',
        why: 'test fixture',
        timeoutMs: 150,
    });
    await sleep(0);
    assert.equal(yFired, 2, 'a released listener never fires again');
    assert.equal(await afterRelease, 'denied');
    await sleep(50);

    // The caller-held unsubscribe works too (host-side callers can use it).
    releaseX();
    assert.equal(countAppApprovalListeners(), 0, 'nothing retained once every owner is released');

    // Bounded even when nobody releases: 20 registrations under one owner must
    // not retain 20 listeners (the per-owner cap is 8).
    for (let i = 0; i < 20; i++) subscribeAppPendingApprovals('leaky-session', 'app-x', () => {});
    assert.ok(
        countAppApprovalListeners('leaky-session') <= 8,
        `a runaway onPending loop is capped, got ${countAppApprovalListeners('leaky-session')}`,
    );
    releaseAppApprovalListeners('leaky-session');
    // And bounded across owners: 200 never-released sessions must not retain 200
    // owners' worth of listeners (the global cap is 64).
    for (let i = 0; i < 200; i++) subscribeAppPendingApprovals(`ghost-${i}`, 'app-x', () => {});
    assert.ok(
        countAppApprovalListeners() <= 64,
        `never-released owners are evicted, got ${countAppApprovalListeners()}`,
    );
    for (let i = 0; i < 200; i++) releaseAppApprovalListeners(`ghost-${i}`);
    assert.equal(countAppApprovalListeners(), 0);

    // ── The bridge must actually APPLY the filter + the owned subscription ────
    // filterApprovalsForApp being correct is worthless if the bridge forgets to
    // call it, and that half is invisible to a unit test of this module.
    const bridge = readFileSync(join(process.cwd(), 'src/lib/appBridge.ts'), 'utf8');
    assert.ok(
        /pending:\s*\(\)\s*=>\s*filterApprovalsForApp\(listPendingApprovals\(\), appId\)/.test(bridge),
        'appBridge approvals.pending() must filter the snapshot by the calling appId',
    );
    // 🔴 DEPENDENCY (appBridge.ts is owned by another agent): once onPending is
    // migrated, this must assert the owned form instead of merely warning.
    if (/onPending:\s*\(cb: \(\) => void\) => subscribePendingApprovals\(cb\)/.test(bridge)) {
        console.warn(
            '[approvals.test] WARNING: appBridge.ts still wires approvals.onPending to the ' +
                'host-wide subscribePendingApprovals — the per-session listener leak is still open ' +
                'on the bridge side. Migrate it to subscribeAppPendingApprovals(sessionKey, appId, cb) ' +
                'and call releaseAppApprovalListeners(sessionKey) when the app session is disposed.',
        );
    }

    console.log(
        'approvals.test: OK — listPendingApprovals shape/since, filter per-app isolation, resolve empties the queue, ' +
            'subscribe fires, app-scoped listeners are owned/isolated/disposable/bounded, bridge applies the filter',
    );
};

test().catch((err) => {
    console.error(err);
    process.exit(1);
});
