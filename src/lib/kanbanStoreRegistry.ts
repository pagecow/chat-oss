// A module-level registry that lets the NON-React app bridge (lib/appBridge.ts,
// built once per .aip session outside React) reach the LIVE Kanban store owned by
// the React tree (useKanbanStore, mounted once in App.tsx).
//
// Why this exists: the Kanban store is a React hook (useState + useDbPersist +
// useDomainSync). The app bridge is a plain function built in appRuntime.ts with
// no React context. The bridge needs to read boards/columns/cards and mutate them
// (moveCard / updateCard) so .aip apps touch the SAME store the rest of ChatOSS
// uses — not a parallel copy. The hook registers its live API here on mount; the
// bridge reads the registration. Writes go through the store's own methods, so the
// normal persistence (useDbPersist → SQLite) and cross-window sync (useDomainSync)
// fire exactly as if the UI had made the edit.
//
// Pattern: same module-level-singleton seam as globalDataStore.ts / approvals.ts
// (a set/get/notify triplet), but for a live React store handle instead of a cache.

import type { KanbanStore } from '../kanban/useKanbanStore';

let registered: KanbanStore | null = null;

/** Called by useKanbanStore on mount (and re-register on each render is fine —
 *  the handle's methods are stable useCallbacks). */
export const registerKanbanStore = (store: KanbanStore): void => {
    registered = store;
};

/** Called by useKanbanStore on unmount so a stale handle isn't left behind. */
export const unregisterKanbanStore = (): void => {
    registered = null;
};

/** The live Kanban store, or null if the Kanban section hasn't mounted yet
 *  (it always has on desktop — App.tsx mounts useKanbanStore at the root). */
export const getKanbanStore = (): KanbanStore | null => registered;