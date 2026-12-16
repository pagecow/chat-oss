import type { AppSection } from '../components/SectionSwitcher';

// The localStorage key the app boots its section from. Owned here (not App.tsx)
// so the pure loadSection below is unit-testable without mounting the app.
export const SECTION_KEY = 'chatoss.section.v1';

// One-shot request: "when the Code section next mounts, open it in this view".
// Written by flows OUTSIDE the Code section that navigate INTO it with a view
// already chosen — currently the Apps app's "Create an app" (requests 'create').
//
// 🔴 Why a request key instead of just the shared view key: the per-window
// restore (initialCodeView, from the durable window-state record) takes
// precedence over the shared key, so after an update-relaunch a window that was
// on Code would reopen Code even when the user just clicked "Create an app" —
// the user's explicit click must beat the restored view. The request is
// CONSUMED by the CodeSection initializer (removed on read), so it can never
// leak into a later mount or another window.
export const CODE_VIEW_REQUEST_KEY = 'chatoss.code.view.request.v1';
export type CodeViewRequest = 'code' | 'create' | 'remix';

// The section the app lands on at launch. A stored section is restored only
// when it is one of the dock's built-in apps; anything else — including
// 'chat', which is deliberately not a restore target — falls back to the
// Code app, the default landing section.
// A `?section=<id>` query parameter WINS over the stored section, for one boot
// only (it is not persisted). This exists so a section can be opened
// deterministically without clicking: screenshotting each section for visual
// verification, reproducing a section-specific bug, and deep-linking from an
// external tool. It accepts exactly the same allowlist as the stored value, so
// it cannot reach a section the dock does not have — an unknown id is ignored
// and the stored/default section wins.
const sectionFromQuery = (): AppSection | null => {
    try {
        const raw = new URLSearchParams(window.location.search).get('section');
        return raw && isRestorableSection(raw) ? raw : null;
    } catch {
        return null;
    }
};

/** The dock's built-in sections that may be restored at launch. 'chat' is
 *  deliberately absent — it is not a restore target. */
const isRestorableSection = (value: string): value is AppSection =>
    value === 'kanban' ||
    value === 'code' ||
    value === 'models' ||
    value === 'connect' ||
    value === 'files' ||
    value === 'apis' ||
    value === 'apps' ||
    value === 'docs';

export const loadSection = (): AppSection => {
    const fromQuery = sectionFromQuery();
    if (fromQuery) return fromQuery;
    try {
        const stored = localStorage.getItem(SECTION_KEY);
        return stored === 'kanban' ||
            stored === 'code' ||
            stored === 'models' ||
            stored === 'connect' ||
            stored === 'files' ||
            stored === 'apis' ||
            stored === 'apps' ||
            stored === 'docs'
            ? stored
            : 'code';
    } catch {
        return 'code';
    }
};
