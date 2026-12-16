// Run: npx tsx src/lib/contextGauge.test.ts
//
// Guards stableContextLimit — the token gauge's denominator. The gauge must NOT
// flicker to a different max number (and go red when used > default) when a
// settings save that didn't change the model briefly nulls activeContextLength
// (handleSaveSettings → checkOllama → ollamaState 'checking' → the resolve
// effect sets activeContextLength null for one frame). It MUST still reset to
// the default when the model actually changes (switching models / logout), so
// the gauge never shows the prior model's window for a new model.
//
// These exercise the pure limit decision directly — the same function the
// Code engine's tokenUsage memo calls with its last-resolved ref — so they
// prove the gauge's max number stays stable across the transient without
// needing a React render.

import { stableContextLimit, type ResolvedContext } from './contextGauge';
import { DEFAULT_CONTEXT } from './context';

let failures = 0;
const check = (condition: boolean, message: string): void => {
    if (condition) {
        console.log(`  \u2713 ${message}`);
    } else {
        failures += 1;
        console.error(`  \u2717 ${message}`);
    }
};

const LLAMA = 'llama3.1:8b';
const MISTRAL = 'mistral:7b';
const LLAMA_WINDOW = 131072;

console.log('stableContextLimit — non-null activeContextLength uses it directly (unchanged behavior)');
{
    check(
        stableContextLimit(LLAMA_WINDOW, LLAMA, { model: null, length: null }) === LLAMA_WINDOW,
        'a freshly resolved length is returned verbatim, even with no prior resolution',
    );
    check(
        stableContextLimit(8192, MISTRAL, { model: LLAMA, length: LLAMA_WINDOW }) === 8192,
        'the fresh length wins over a stale last-resolved for a different model',
    );
    check(
        stableContextLimit(LLAMA_WINDOW, LLAMA, { model: LLAMA, length: 4096 }) === LLAMA_WINDOW,
        'the fresh length wins over the last-resolved pair for the same model',
    );
}

console.log('stableContextLimit — THE BUG: a transient null with the SAME model keeps the last limit (no flicker)');
{
    const last: ResolvedContext = { model: LLAMA, length: LLAMA_WINDOW };
    // activeContextLength goes null for one frame (ollamaState 'checking' during
    // a settings save that did NOT change the model). The gauge must keep showing
    // the real window, not collapse to DEFAULT_CONTEXT.
    const transientLimit = stableContextLimit(null, LLAMA, last);
    check(transientLimit === LLAMA_WINDOW, 'transient null + unchanged model keeps the resolved window (no flicker)');
    check(
        transientLimit !== DEFAULT_CONTEXT,
        'transient null + unchanged model does NOT collapse to DEFAULT_CONTEXT (the flicker)',
    );
}

console.log('stableContextLimit — the red condition: used exceeds DEFAULT but not the real window');
{
    // The gauge turns red when used > limit (percentage > 100%). A typical Code
    // chat sits well above DEFAULT_CONTEXT (4096) but far below a 131072 window.
    const used = 12000;
    const last: ResolvedContext = { model: LLAMA, length: LLAMA_WINDOW };
    const transientLimit = stableContextLimit(null, LLAMA, last);
    check(
        used <= transientLimit,
        `used=${used} stays under the stable limit=${transientLimit} (gauge does NOT go red during the transient)`,
    );
    check(
        used > DEFAULT_CONTEXT,
        `used=${used} WOULD exceed DEFAULT_CONTEXT=${DEFAULT_CONTEXT} (proving the old null-fallback was the red flicker)`,
    );
}

console.log('stableContextLimit — a model change DOES reset to the default (no stale prior window)');
{
    // Model switched to mistral but its window hasn't resolved yet AND the
    // effect has nulled activeContextLength (e.g. daemon mid-probe). The gauge
    // must NOT show llama's 131072 for mistral — fall back to the default.
    check(
        stableContextLimit(null, MISTRAL, { model: LLAMA, length: LLAMA_WINDOW }) === DEFAULT_CONTEXT,
        'null + a DIFFERENT model falls back to DEFAULT_CONTEXT (model change resets)',
    );
    check(
        stableContextLimit(null, MISTRAL, { model: LLAMA, length: LLAMA_WINDOW }) !== LLAMA_WINDOW,
        'null + a different model does NOT reuse the prior model window',
    );
}

console.log('stableContextLimit — no model / never resolved / null last fall back to DEFAULT_CONTEXT');
{
    check(
        stableContextLimit(null, null, { model: LLAMA, length: LLAMA_WINDOW }) === DEFAULT_CONTEXT,
        'null + no active model falls back to DEFAULT_CONTEXT (logout / cleared model)',
    );
    check(
        stableContextLimit(null, LLAMA, { model: null, length: null }) === DEFAULT_CONTEXT,
        'null + same model but no prior resolution falls back to DEFAULT_CONTEXT (fresh start)',
    );
    check(
        stableContextLimit(null, LLAMA, { model: LLAMA, length: null }) === DEFAULT_CONTEXT,
        'null + same model but last.length null falls back to DEFAULT_CONTEXT',
    );
}

console.log('stableContextLimit — end-to-end ride-out of the transient (resolve → null → re-resolve)');
{
    // The exact lifecycle the Code engine's memo sees across a settings save:
    //   1. resolved at 131072 for llama
    //   2. checkOllama flips ollamaState to 'checking' → effect nulls the state
    //   3. checkOllama settles → effect re-resolves (same cached value)
    // The ref is updated only on a SUCCESSFUL resolve (mirroring the engine), so
    // the null frame reads the prior pair and the limit never moves.
    const last: ResolvedContext = { model: null, length: null };

    // frame 1 — resolved
    const limitResolved = stableContextLimit(LLAMA_WINDOW, LLAMA, last);
    check(limitResolved === LLAMA_WINDOW, 'frame 1 (resolved): limit is the real window');
    // the engine records the successful resolve into the ref
    last.model = LLAMA;
    last.length = LLAMA_WINDOW;

    // frame 2 — transient null (settings save, model unchanged)
    const limitTransient = stableContextLimit(null, LLAMA, last);
    check(limitTransient === LLAMA_WINDOW, 'frame 2 (transient null): limit stays at the real window (no flicker)');

    // frame 3 — re-resolved to the same cached value
    const limitReresolved = stableContextLimit(LLAMA_WINDOW, LLAMA, last);
    check(limitReresolved === LLAMA_WINDOW, 'frame 3 (re-resolved): limit is the real window again');

    check(
        limitResolved === limitTransient && limitTransient === limitReresolved,
        'the limit is identical across all three frames (the gauge max number never changes)',
    );
}

if (failures > 0) {
    console.error(`\n${failures} test(s) FAILED`);
    process.exit(1);
} else {
    console.log('\nAll contextGauge tests passed.');
}