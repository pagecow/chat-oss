// Run: npx tsx src/lib/shallowProps.test.ts
//
// Guards the memoization semantics of the shared chat-props factory
// (lib/useChatProps.ts). The six per-section props bundles used to be six
// hand-written useMemo dep arrays — one missing entry (settings
// .orchestratorAlwaysDefaultModel) meant six engines silently kept a stale
// value. useChatProps replaces those arrays with a contents comparison, so
// shallowEqualProps IS the dependency check now: if it reports "equal" when a
// value changed, an engine goes stale; if it reports "changed" when nothing
// did, every chat pane re-renders on every streamed token (visible input lag).
// Both directions are asserted below.

import { shallowEqualProps } from './shallowProps';

let failures = 0;
const assert = (condition: boolean, message: string) => {
    if (condition) console.log(`  ✓ ${message}`);
    else {
        failures += 1;
        console.error(`  ✗ ${message}`);
    }
};

console.log('shallowEqualProps — stability (must NOT report a change when nothing changed)');
{
    const models = [{ name: 'a' }];
    const onToggle = () => {};
    const a = { models, modelName: 'a', webSearchEnabled: false, onToggleWebSearch: onToggle };
    const b = { models, modelName: 'a', webSearchEnabled: false, onToggleWebSearch: onToggle };
    assert(shallowEqualProps(a, b), 'distinct literals with identical values compare equal');
    assert(shallowEqualProps(a, a), 'same reference compares equal');
    // Key ORDER is not part of a props bundle's meaning — spreading a base object
    // in a different order must not churn the identity.
    const reordered = { onToggleWebSearch: onToggle, webSearchEnabled: false, modelName: 'a', models };
    assert(shallowEqualProps(a, reordered), 'key order does not matter');
}

console.log('shallowEqualProps — sensitivity (must report a change for every changed value)');
{
    const base = { models: ['a'], modelName: 'a', orchestratorAlwaysDefaultModel: false };
    // The exact bug this refactor exists to make impossible: a boolean setting
    // read into the bundle but forgotten in the dep array.
    assert(
        !shallowEqualProps(base, { ...base, orchestratorAlwaysDefaultModel: true }),
        'a flipped boolean setting is detected (the orchestratorAlwaysDefaultModel bug)',
    );
    assert(!shallowEqualProps(base, { ...base, modelName: 'b' }), 'a changed string is detected');
    assert(!shallowEqualProps(base, { ...base, models: ['a'] }), 'a new array identity is detected (shallow, not deep)');
    assert(!shallowEqualProps({ f: () => {} }, { f: () => {} }), 'a new function identity is detected');
}

console.log('shallowEqualProps — key sets (the per-section optional fields)');
{
    // Connect/Auto omit cloudFullCatalog + onOpenModelsApp entirely; Kanban/Code/
    // Create pass both. Adding or dropping an optional field is a real change.
    const withCatalog = { modelName: 'a', cloudFullCatalog: [] as unknown[] };
    const withoutCatalog = { modelName: 'a' };
    assert(!shallowEqualProps(withCatalog, withoutCatalog), 'extra key on the left is detected');
    assert(!shallowEqualProps(withoutCatalog, withCatalog), 'extra key on the right is detected');
    // Same key COUNT but different key NAMES, both undefined — the length check
    // alone would call these equal, so presence is verified per key.
    assert(
        !shallowEqualProps({ onOpenModelsApp: undefined }, { cloudFullCatalog: undefined }),
        'same-size objects with different undefined-valued keys are not equal',
    );
    // An explicitly-undefined optional field is not the same as an absent one.
    assert(
        !shallowEqualProps({ modelName: 'a', onOpenModelsApp: undefined }, { modelName: 'a' }),
        'an explicit undefined is distinct from an absent key',
    );
    assert(shallowEqualProps({}, {}), 'two empty objects compare equal');
}

console.log('shallowEqualProps — NaN and -0 (Object.is, not ===)');
{
    // Object.is(NaN, NaN) is true: a context length that is NaN twice running
    // must not be reported as a change (=== would churn the identity forever).
    assert(shallowEqualProps({ n: NaN }, { n: NaN }), 'NaN equals NaN (no identity churn)');
    assert(!shallowEqualProps({ n: 0 }, { n: -0 }), '0 and -0 differ under Object.is');
}

if (failures > 0) {
    console.error(`\n${failures} test(s) FAILED`);
    process.exit(1);
} else {
    console.log('\nAll shallowProps tests passed.');
}
