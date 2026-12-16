// Pure selection logic for the dock's "running" section — no React, no stores,
// no localStorage. Unit-testable like src/code/turn/*.ts (run with npx tsx).
//
// Problem: an external .aip app that is OPEN (running) but hidden from the dock
// (dockVisible false) renders NO pill — the user has no way to see it or click
// back to it. The macOS dock solves this with a divider between the pinned apps
// and the running-but-unpinned apps; we do the same. This helper computes the
// set of apps to render in that divided section.
//
// Definitions (see src/App.tsx + src/lib/appRegistry.ts):
//   • `openAppIds`  — the ids of every currently-running external app
//     (App.tsx `openApps`; the foreground one is `externalAppId`). Built-in
//     sections are never "open" here — only mounted .aip apps.
//   • `installed`   — the app registry (lib/appRegistry `useInstalledApps`):
//     one entry per built-in section + one per installed .aip app, each with a
//     `dockVisible` flag and (for externals) a name + icon data URL.
//
// An app is "open but not docked" iff it is in `openAppIds` AND has no pill of
// its own — i.e. its registry entry is an external app with dockVisible false.
// An open app that IS dockVisible already renders its own pill (the regular
// section highlights it as the active app), so it is deliberately NOT returned
// here — no duplicate pill.

/** A running-section pill: just enough to render an icon + label. */
export interface DockRunningApp {
    id: string;
    name: string;
    /** The manifest icon as a data URL (may be absent → caller renders a
     *  first-letter fallback chip). */
    icon?: string;
}

/** The minimal slice of an InstalledApp the helper actually reads. Accepting
 *  a structural superset keeps the helper decoupled from the full registry
 *  type (and lets tests pass tiny hand-built fixtures). */
export interface InstalledAppLike {
    /** A built-in section id OR an external app id ('com.example.notepad'). */
    module: string;
    dockVisible: boolean;
    /** Absent/'builtin' = ships inside ChatOSS; 'external' = installed from a
     *  .aip file. Only externals can be running-and-hidden. */
    origin?: 'builtin' | 'external';
    /** External apps only: display name + icon data URL for the dock. */
    name?: string;
    icon?: string;
}

/**
 * The apps that are OPEN (running) but have NO pill in the dock — to be
 * rendered in the dock's divided "running" section (after the divider).
 *
 * `openAppIds` is the set of currently-running external app ids; `installed`
 * is the registry. The result preserves `openAppIds` order (the order apps
 * were opened, as App.tsx maintains it) and is stable. An open app that already
 * has a pill (dockVisible true) is excluded so it is never duplicated.
 */
export function openButNotDocked(
    openAppIds: Iterable<string>,
    installed: Iterable<InstalledAppLike>,
): DockRunningApp[] {
    // Index the registry by module id for an O(open) lookup below. A Map (not a
    // plain object) so external ids that collide with Object.prototype names
    // (e.g. a hypothetical 'com.app.constructor') are safe.
    const registry = new Map<string, InstalledAppLike>();
    for (const app of installed) registry.set(app.module, app);

    const out: DockRunningApp[] = [];
    for (const id of openAppIds) {
        const app = registry.get(id);
        // Skip ids with no registry entry (an app uninstalled while still
        // listed as open — App.tsx prunes these, but stay defensive) and any
        // id that already has its own pill. Only an EXTERNAL app whose
        // dockVisible is false qualifies: built-ins are permanent (they keep a
        // pill even when "hidden" is refused for pinned apps, and a hidden
        // left-side built-in simply isn't "running" in the .aip sense), and a
        // dockVisible external already renders its own pill.
        if (!app || app.dockVisible) continue;
        if (app.origin !== 'external') continue;
        out.push({ id, name: app.name ?? id, icon: app.icon });
    }
    return out;
}