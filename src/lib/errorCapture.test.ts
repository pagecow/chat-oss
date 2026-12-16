// Run: npx tsx src/lib/errorCapture.test.ts
//
// The always-on webview error collector (postmortem card 1): the formatting of
// a captured error and the install guard. The two-day hunt ended the moment a
// production build had window.addEventListener('error') armed — this locks the
// collector's contract:
//
//   • message + stack + source + app version + timestamp all land in the
//     persisted record;
//   • oversized payloads are capped (a runaway error must not grow a row
//     without bound);
//   • install is idempotent via a window flag that is NEVER cleared — React
//     StrictMode's dev double-mount must neither re-arm nor disarm it (the
//     hunt's probes died exactly this way: a guard that cleared its timer on
//     cleanup never ran).

import assert from 'node:assert/strict';
import {
    buildErrorRecord,
    installErrorCapture,
    shouldRecordError,
    INITIAL_ERROR_LIMITER_STATE,
    type ErrorLimiterState,
    type ErrorRecordAction,
} from './errorCapture';

// ── record formatting ─────────────────────────────────────────────────────────
{
    const record = buildErrorRecord(
        'ReferenceError: r is not defined',
        'at handler (xterm.js:1:1)',
        'window.onerror',
        '1.15.3',
        1_700_000_000_000,
    );
    assert.equal(record.message, 'ReferenceError: r is not defined');
    assert.equal(record.stack, 'at handler (xterm.js:1:1)');
    assert.equal(record.source, 'window.onerror');
    assert.equal(record.appVersion, '1.15.3');
    assert.equal(record.timestamp, 1_700_000_000_000);
}

{
    // A missing message still produces a record — the collector must never
    // drop an event because one field was empty.
    const record = buildErrorRecord('', undefined, 'unhandledrejection', null, 5);
    assert.equal(record.message, '(no message)');
    assert.equal(record.stack, undefined);
    assert.equal(record.appVersion, undefined);
}

{
    // Oversized payloads are capped: a runaway error string must not grow a
    // db row without bound.
    const record = buildErrorRecord('x'.repeat(10_000), 'y'.repeat(20_000), 'error-boundary', null, 1);
    assert.equal(record.message.length, 2_000, 'messages cap at 2000 chars');
    assert.equal(record.stack?.length, 8_000, 'stacks cap at 8000 chars');
}

// ── install idempotence (the StrictMode lesson) ───────────────────────────────
{
    // A minimal window shim: the flag lives on the window object, exactly like
    // the real install.
    const listeners: string[] = [];
    const windowShim = {
        addEventListener: (name: string) => {
            listeners.push(name);
        },
    } as unknown as Window & typeof globalThis;
    const previous = globalThis.window;
    try {
        (globalThis as { window?: unknown }).window = windowShim;
        installErrorCapture();
        installErrorCapture();
        installErrorCapture();
        assert.deepEqual(
            listeners,
            ['error', 'unhandledrejection'],
            'the listeners are registered exactly once, however often install runs',
        );
        // The flag is set and never cleared — StrictMode remounts cannot
        // re-arm or disarm the collector.
        assert.equal(
            (windowShim as unknown as Record<string, unknown>).__chatossErrorCaptureInstalled,
            true,
            'the window flag stays set',
        );
    } finally {
        (globalThis as { window?: unknown }).window = previous;
    }
}

// ── shouldRecordError: dedupe + rate limit (an error storm must not become
// an IPC storm) ────────────────────────────────────────────────────────────
//
// A tiny driver: feeds one (key, atMs) call at a time through the real
// reducer, threading its own returned state to the next call — exactly how
// captureWebviewError's module-level `limiterState` is threaded for real.
const drive = () => {
    let state: ErrorLimiterState = INITIAL_ERROR_LIMITER_STATE;
    return (key: string, atMs: number): ErrorRecordAction[] => {
        const { actions, nextState } = shouldRecordError(key, atMs, state);
        state = nextState;
        return actions;
    };
};

{
    // The very first call always records, with nothing to fold in.
    const record = drive();
    assert.deepEqual(record('boom:window.onerror', 0), [{ kind: 'record', suppressedDuplicates: 0 }]);

    // Two identical repeats within 1s are dropped silently...
    assert.deepEqual(record('boom:window.onerror', 100), [], 'a repeat within 1s is a silent duplicate');
    assert.deepEqual(record('boom:window.onerror', 200), [], 'a second repeat is also silent');

    // ...and folded into the next DISTINCT key's own record.
    assert.deepEqual(
        record('other:window.onerror', 300),
        [{ kind: 'record', suppressedDuplicates: 2 }],
        'the 2 suppressed dupes fold into the next distinct record',
    );

    // A repeat of THAT key after the 1s dedupe window has elapsed is its own
    // fresh record, not a dupe of the one 1000ms+ ago.
    assert.deepEqual(
        record('other:window.onerror', 1_300),
        [{ kind: 'record', suppressedDuplicates: 0 }],
        'a repeat outside the dedupe window records again',
    );
}

{
    // 20 distinct messages inside one rolling second all record normally —
    // the cap is on volume, dedupe never even enters into it here.
    const record = drive();
    for (let i = 0; i < 20; i += 1) {
        assert.deepEqual(
            record(`err-${i}`, i),
            [{ kind: 'record', suppressedDuplicates: 0 }],
            `message ${i} of 20 is under the cap`,
        );
    }
    // The 21st+ DIFFERENT messages in the SAME window are dropped and
    // counted, not recorded — a storm of distinct messages must not sail
    // through just because dedupe only catches IDENTICAL ones.
    assert.deepEqual(record('err-20', 20), [], 'the 21st distinct message this window is rate-limited');
    assert.deepEqual(record('err-21', 21), [], 'the 22nd is too');
    assert.deepEqual(record('err-22', 22), [], 'the 23rd is too');

    // Once the window rolls over, the tally (3 suppressed) is flushed as ONE
    // summary record, and this call's own (different, under-the-new-cap)
    // message still gets through in the same decision — the summary must
    // never cost a real error its own record.
    assert.deepEqual(record('err-23', 1_050), [
        { kind: 'rate-limit-summary', suppressedCount: 3 },
        { kind: 'record', suppressedDuplicates: 0 },
    ]);

    // The summary is a ONE-SHOT per window: the next call in the new window
    // does not repeat it.
    assert.deepEqual(record('err-24', 1_060), [{ kind: 'record', suppressedDuplicates: 0 }]);
}

{
    // A message identical to one that got rate-limited is STILL deduped
    // (checked first, regardless of the rate-limit window's state) — and its
    // fold-in count survives the rate-limited gap to land on whatever record
    // actually gets emitted next, even under a different key.
    const record = drive();
    for (let i = 0; i < 20; i += 1) record(`fill-${i}`, i);
    assert.deepEqual(record('dup', 20), [], 'the 21st distinct message this window is rate-limited');
    assert.deepEqual(
        record('dup', 20 + 500),
        [],
        'a repeat of that rate-limited message is deduped, not counted as a second rate-limit hit',
    );
    const afterRollover = record('finally', 20 + 1_000);
    assert.deepEqual(afterRollover, [
        { kind: 'rate-limit-summary', suppressedCount: 1 },
        { kind: 'record', suppressedDuplicates: 1 },
    ]);
}

console.log('errorCapture — record formatting, payload caps, StrictMode-proof install guard, dedupe + rate limit');
