// Web search (the composer's globe toggle) is a PER-SECTION user choice: Chat,
// Kanban, Code, Models, Connect, Auto and Create each hold their own persisted
// preference, so turning it on in one composer never turns it on elsewhere.
//
// Extracted from App.tsx alongside the chat-props factory (lib/useChatProps.ts)
// because it is the same duplication in miniature: the old code kept the state
// map here and then wrote SEVEN near-identical `useCallback(() => toggleFor(s))`
// wrappers beside it, so adding a section meant remembering to add an eighth.
// The togglers are now derived from the section list, which is also what types
// the state map — one list, no way for them to drift apart.

import { useCallback, useMemo, useState } from 'react';

export const WEB_SEARCH_SECTIONS = ['chat', 'kanban', 'code', 'models', 'connect', 'auto', 'create'] as const;
export type WebSearchSection = (typeof WEB_SEARCH_SECTIONS)[number];

// The un-suffixed key is the retired app-global setting, read once as the seed so
// an existing preference carries over into every section.
const LEGACY_WEB_SEARCH_KEY = 'chatoss.webSearch.v1';
const webSearchKey = (section: WebSearchSection) => `chatoss.webSearch.${section}.v1`;
const loadWebSearchPref = (section: WebSearchSection): boolean =>
    (localStorage.getItem(webSearchKey(section)) ?? localStorage.getItem(LEGACY_WEB_SEARCH_KEY)) === 'true';

export interface WebSearchPrefs {
    /** The current per-section choice. */
    enabled: Record<WebSearchSection, boolean>;
    /**
     * One handler per section, MOUNT-STABLE — these go straight into the chat-props
     * bundles, which memoize on contents, so a fresh identity per render would
     * re-render every chat pane on every streamed token.
     */
    toggle: Record<WebSearchSection, () => void>;
}

export function useWebSearchPrefs(): WebSearchPrefs {
    const [enabled, setEnabled] = useState<Record<WebSearchSection, boolean>>(() => {
        const initial = {} as Record<WebSearchSection, boolean>;
        for (const section of WEB_SEARCH_SECTIONS) initial[section] = loadWebSearchPref(section);
        return initial;
    });
    const toggleFor = useCallback((section: WebSearchSection) => {
        setEnabled((prev) => {
            const next = !prev[section];
            localStorage.setItem(webSearchKey(section), String(next));
            return { ...prev, [section]: next };
        });
    }, []);
    // Built once (toggleFor is mount-stable), so each section's handler keeps the
    // same identity for the life of the app.
    const toggle = useMemo(() => {
        const handlers = {} as Record<WebSearchSection, () => void>;
        for (const section of WEB_SEARCH_SECTIONS) handlers[section] = () => toggleFor(section);
        return handlers;
    }, [toggleFor]);
    return { enabled, toggle };
}
