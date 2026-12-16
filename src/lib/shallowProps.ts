// Shallow structural comparison for prop bundles — the primitive that lets
// `useChatProps` memoize WITHOUT a hand-written dependency array (see
// lib/useChatProps.ts for why that matters).
//
// Deliberately React-free so the tsx test suite (`npx tsx src/lib/*.test.ts`)
// can exercise it. The hooks that use it can't be unit-tested in this repo —
// there is no renderer in the test harness — so this pure core is the only
// automated net under the memoization semantics.

/**
 * True when `a` and `b` have the same own-key SET and every value is
 * `Object.is`-equal.
 *
 * Shallow on purpose: prop bundles carry values that are already memoized one
 * level up (`useMemo`'d arrays, `useCallback`'d handlers, primitives), so a
 * meaningful change always shows up as a changed identity at this level. Going
 * deeper would be both slower and wrong — it would hide a genuinely new array.
 *
 * A key present with an `undefined` value is NOT the same as an absent key: the
 * length check alone can't tell `{a: undefined}` from `{b: undefined}`, so
 * presence is verified per key.
 */
export function shallowEqualProps(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
    if (a === b) return true;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (const key of keys) {
        if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
        if (!Object.is(a[key], b[key])) return false;
    }
    return true;
}
