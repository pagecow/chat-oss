// The shared chat-props factory.
//
// Six sections run their own chat engine — Kanban, Code, Create (Apps > Create),
// Models, Connect and Auto — and every one of them needs the same bundle of
// app-wide wiring: the model list + picker handlers, pull/delete, the Ollama
// connection label, the prompt/reasoning defaults, and the cloud account state.
// They differ in exactly FOUR fields (see SectionScopedKey below).
//
// 🔴 Why this file exists — the bug class it removes.
// App.tsx used to assemble that bundle six times, each with its own ~24-entry
// useMemo dependency array. `settings.orchestratorAlwaysDefaultModel` was read
// into all six objects and listed in NONE of the six arrays, so flipping that
// setting never rebuilt any bundle and all six engines kept the launch-time
// value. One mistake, six identical bugs — because the code was copied six
// times. Consolidating into one factory is half the fix; the other half is that
// this factory has NO dependency array to get wrong.
//
// Instead of listing dependencies by hand, `useShallowStable` memoizes a bundle
// on its own CONTENTS: the identity changes exactly when some field's value
// changes (`Object.is`, per key — see lib/shallowProps.ts). That makes the next
// added field correct automatically. It is also strictly more correct than the
// arrays it replaces, which additionally omitted `onModelChange` and
// `onSaveCloudModel` (harmless only because both happen to be mount-stable).
//
// 🔴 The counterpart hazard: identity STABILITY.
// These bundles feed engines whose turn loops memoize on mount-stable callbacks,
// and the panes re-render on every streamed token — so a bundle that gets a new
// identity every render shows up directly as composer input lag. Contents-based
// memoization only holds if every value put IN is itself stable, which means
// callers must pass `useCallback`/`useMemo` values, never inline arrows. That is
// why App.tsx hoists `onOpenSettings`/`onCloudSignIn` into named callbacks
// rather than writing `() => setSettingsOpen(true)` at the call site: an inline
// arrow is a fresh identity every render and would defeat the whole thing.

import { useMemo, useRef } from 'react';
import type { KanbanChatProps } from '../kanban/KanbanSection';
import { shallowEqualProps } from './shallowProps';

// The only fields that legitimately differ between sections:
//  • webSearchEnabled / onToggleWebSearch — the globe toggle is a per-section
//    choice (turning it on in Code must not turn it on in Kanban).
//  • cloudFullCatalog — Kanban/Code/Create/Models classify WHY a saved cloud
//    model is gated; Connect/Auto never surface that, so they omit it.
//  • onOpenModelsApp — the picker's "Browse & save models" jump. Models omits it
//    (it IS that app); Connect/Auto omit it too.
type SectionScopedKey = 'webSearchEnabled' | 'onToggleWebSearch' | 'cloudFullCatalog' | 'onOpenModelsApp';

/**
 * The app-wide half of the bundle — identical for every section. Derived from
 * KanbanChatProps by subtraction, so a field added to the consumer type lands
 * here automatically and App.tsx won't compile until it's supplied once.
 */
export type ChatPropsBase = Omit<KanbanChatProps, SectionScopedKey>;

/** The per-section half — what each call site supplies on top of the base. */
export type ChatPropsSection = Pick<KanbanChatProps, SectionScopedKey>;

/**
 * Hold `next` until one of its own values actually changes.
 *
 * Equivalent to `useMemo(() => next, [...every field of next])` — the memo the
 * six copies were each trying and failing to write — with the dependency list
 * derived from the object rather than restated beside it.
 *
 * The ref write during render is the standard "keep the previous value" pattern
 * and is safe under StrictMode/concurrent re-renders: a discarded render can
 * only ever store a value that compared EQUAL to the committed one, so the
 * worst case is an extra identity change, never a stale field.
 */
function useShallowStable<T extends object>(next: T): T {
    const held = useRef(next);
    if (!shallowEqualProps(held.current as Record<string, unknown>, next as Record<string, unknown>)) {
        held.current = next;
    }
    return held.current;
}

/**
 * Memoize the shared wiring once, at the app root. Pass a plain object literal —
 * its own identity is irrelevant, only the field values are compared.
 *
 * Every value handed in must be stable across renders that didn't change it
 * (state, `useMemo`, `useCallback`, or a primitive). Never an inline arrow.
 */
export function useChatPropsBase(base: ChatPropsBase): ChatPropsBase {
    return useShallowStable(base);
}

/**
 * Build one section's bundle: the shared base plus that section's four fields.
 *
 * The returned object is allocated only when the base or one of the section
 * fields changed, so the identity is as stable as the six hand-rolled memos were
 * — and it tracks `cloudFullCatalog`/`onOpenModelsApp`, which some of those
 * arrays quietly did not.
 */
export function useChatProps(base: ChatPropsBase, section: ChatPropsSection): KanbanChatProps {
    const stableSection = useShallowStable(section);
    return useMemo(() => ({ ...base, ...stableSection }), [base, stableSection]);
}
