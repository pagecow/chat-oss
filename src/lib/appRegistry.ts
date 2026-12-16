// The app registry — the "OS layer" of ChatOSS.
//
// ChatOSS is an OS; the dock sections are its APPS (see the terminology note in
// AGENTS.md). This module is the OS's installed-apps table: every app is
// described by an AppDescriptor (identity + the data domains it owns), and the
// user's install state (installed? shown in the dock?) is a small persisted
// registry the dock, the native-menu handler, and the Apps app all read through
// one subscription. lib/aip.ts turns any installed app into a portable .aip
// file (AI Program) and back.
//
// v1 reality, stated honestly: apps are BUILT-IN modules (their React code
// ships in the ChatOSS bundle). A .aip file binds to a built-in module by name —
// exporting/importing moves the app's IDENTITY + DATA between machines and
// installs/uninstalls it from this OS's registry; it does not ship third-party
// code. The registry is the seam a real plugin runtime would slot into later.
//
// Shared vs scoped, the OS contract:
//   • SHARED OS SERVICES any app may consume: the Global Data Store
//     (lib/globalDataStore.ts), the Global Tools Store (lib/globalToolsStore.ts
//     — MCP tools flow through here now, as Connect's contributions), the Chat
//     API (lib/chatApi.ts), the Terminal API (lib/terminalApi.ts), the File API
//     (lib/fileApi.ts), the model picker, web tools, ask_question, theme,
//     SQLite persistence (lib/db.ts). See docs/architecture.md.
//   • SCOPED to each app: its private data (lib/scopedDataStore.ts) and private
//     tools, its own SQLite domains (dataFiles below), its own engine/toolset,
//     its own localStorage UI keys.

import { useSyncExternalStore } from 'react';
import type { AppSection } from '../components/SectionSwitcher';
import type { AppManifest, DataStoreRequest, ToolsStoreRequest, AppCapability } from './appManifest';
import { supersedeClaimsOf } from './appManifest';
import { broadcastSingleton, onSingletonChanged } from './singletonSync';
import type { AppFolder } from './appRuntime';
import { ENGINE_SERVICE_ID, engineServiceManifest, engineServiceFolder } from './engineService';

export interface AppDescriptor {
    /** The built-in module this app binds to (== the dock section id). */
    module: AppSection;
    name: string;
    description: string;
    /** Bumped when the app meaningfully changes (recorded in exported .aip files). */
    version: string;
    /** The Apps manager itself — the OS control panel. */
    system?: boolean;
    /** Which side of the dock divider the app lives on. 'left' (default) =
     *  reorderable labeled pills the user can hide. 'right' = the UTILITY side
     *  next to the Settings gear (settings-adjacent apps like Connect and
     *  Docs): icon-only, hover tooltip, PINNED — cannot be hidden from the dock. */
    dockSide?: 'left' | 'right';
    /** SQLite content-file names this app owns (keys of CONTENT_FILES in lib/db.ts) —
     *  what travels in its .aip and what a delete-with-data wipes. */
    dataFiles: string[];
    /** Note shown in the Apps manager about data deliberately NOT exported. */
    exportNote?: string;

    // ── OS-level manifest declarations (v2 architecture) ─────────────────────
    // These declare what this built-in app CONTRIBUTES to the global stores.
    // Built-in apps are pre-approved (builtIn: true) — no prompts. See
    // docs/architecture.md §8.
    /** Data keys this app contributes to the Global Data Store. */
    dataStoreRequests?: DataStoreRequest[];
    /** Tools this app contributes to the Global Tools Store. */
    toolsStoreRequests?: ToolsStoreRequest[];
    /** OS capabilities this app uses. */
    capabilities?: AppCapability[];
    /** Private data keys scoped to this app (not shared). */
    scopedDataKeys?: string[];
}

// 🔴 EVERY app in APP_DESCRIPTORS is BUILT-IN and PERMANENT: hardcoded into
// ChatOSS, never deletable — only hideable from the dock. Deletion is reserved
// for apps installed from OUTSIDE ChatOSS (a future app store / third-party
// .aip runtime), which will carry origin: 'external' in the registry. This is
// an owner decision (2026-07-16): the OS ships with its apps the way macOS
// ships with Finder.

// One descriptor per built-in app. ORDER = the native Apps menu / fresh-dock order.
export const APP_DESCRIPTORS: AppDescriptor[] = [
    {
        module: 'code',
        name: 'Code',
        description: 'An agentic coding workspace: project tree, editor, diff, a real terminal, and a coding agent.',
        version: '1.0',
        dataFiles: ['code-chats.json'],
        capabilities: ['terminal', 'chatApi', 'fileAccess', 'fileDrop'],
        dataStoreRequests: [
            { key: 'code.projects', what: 'Recent project paths', why: 'So other apps can reference open projects.' },
        ],
        toolsStoreRequests: [
            { toolName: 'code_read_file', description: 'Read a file from a project', why: 'Lets the AI read project files.' },
            { toolName: 'code_write_file', description: 'Write a file to a project', why: 'Lets the AI edit project files.' },
        ],
        scopedDataKeys: ['code.sessions', 'code.settings'],
    },
    {
        module: 'kanban',
        name: 'Kanban',
        description: 'Projects and boards you manage by hand and through a board-editing agent.',
        version: '1.0',
        dataFiles: ['kanban-boards.json', 'kanban-chats.json'],
        capabilities: ['chatApi'],
        dataStoreRequests: [
            { key: 'kanban.boards', what: 'Kanban boards and their cards', why: 'So other apps can read board state and create tasks.' },
            { key: 'kanban.folders', what: 'Kanban project folders', why: 'So other apps can organize projects.' },
        ],
        toolsStoreRequests: [
            { toolName: 'kanban_create_card', description: 'Create a kanban card', why: 'Lets the AI create tasks on boards.' },
            { toolName: 'kanban_move_card', description: 'Move a kanban card', why: 'Lets the AI update task status.' },
        ],
        scopedDataKeys: ['kanban.uiState'],
    },
    {
        module: 'chat',
        name: 'Chat',
        description: 'A private streaming chat with your local and cloud models.',
        version: '1.0',
        dataFiles: ['chat.json'],
        capabilities: ['chatApi'],
        scopedDataKeys: ['chat.uiState'],
    },
    {
        module: 'models',
        name: 'Models',
        description: 'Browse, compare, and save models — local Ollama and the cloud catalog.',
        version: '1.0',
        dataFiles: ['models-chats.json'],
        capabilities: ['chatApi'],
        dataStoreRequests: [
            { key: 'models.saved', what: 'Saved cloud models', why: 'So other apps know which models the user prefers.' },
        ],
        scopedDataKeys: ['models.uiState'],
    },
    {
        module: 'connect',
        name: 'Connect',
        description: 'Wire MCP servers into ChatOSS — their tools become available to the AI in every app.',
        version: '1.0',
        dockSide: 'right',
        dataFiles: ['connect-chats.json'],
        exportNote: 'Server credentials never leave this Mac.',
        capabilities: ['chatApi', 'fileAccess'],
        // Connect's key contribution: MCP tools flow into the Global Tools Store.
        // The toolsStoreRequests list is dynamic (depends on connected servers),
        // so Connect registers them at runtime via registerTool(). This entry
        // documents the intent; the runtime registration happens in mcpRuntime.ts.
        toolsStoreRequests: [
            { toolName: 'mcp_tools', description: 'MCP server tools (dynamically registered from connected servers)', why: 'Makes external service tools available to every app\'s AI agent.' },
        ],
        scopedDataKeys: ['connect.servers'],
    },
    {
        module: 'apis',
        name: 'API Explorer',
        description: 'Every API on this machine: the platform surface, each app\'s exported APIs, the global tool set, and this build.',
        version: '1.0',
        dockSide: 'left',
        // Pure introspection: it reads the platform registry, the app-to-app
        // listing and the global tool store, and owns no content of its own.
        dataFiles: [],
    },
    {
        module: 'files',
        name: 'Drive',
        // 🔴 The MODULE id stays 'files' — it is a persisted routing key (the
        // stored section, the dock order, the section allowlists). Renaming the
        // id would silently misroute every user who had this section open. Only
        // the display name changes.
        description: 'Every app\'s ChatOSS-managed storage, browsable in one place — and backed up to your own cloud bucket.',
        version: '1.0',
        dockSide: 'left',
        // Files has no own SQLite content-file: what it shows lives in the
        // drive_files table + the drive/ tree (docs/drive-design.md §3), a
        // separate on-disk store the account export/import feature doesn't
        // reach — see exportNote.
        dataFiles: [],
        exportNote: 'Drive files are not included in the data export/import — they are a separate on-disk store.',
        // Export to disk… uses a native save dialog; Reveal in Finder/Explorer
        // opens the real OS file browser. Files is a TRUSTED built-in (it calls
        // driveApi/fileApi/desktop directly, not through the .aip bridge), so
        // this capability entry documents intent rather than gating anything.
        capabilities: ['fileAccess'],
    },
    {
        module: 'apps',
        name: 'Apps',
        description: 'The OS app manager: install and run your apps, and build new ones.',
        version: '1.0',
        system: true,
        // Apps is a real left-side app now (owner decision 2026-07-20): a
        // colorful reorderable tile alongside Code/Kanban/Chat, not a quiet
        // right-side utility. It still owns the Apps + Create nav inside itself.
        dockSide: 'left',
        dataFiles: [],
        capabilities: ['fileAccess', 'fileDrop', 'chatApi'],
        scopedDataKeys: ['apps.installState', 'apps.create'],
    },
    {
        module: 'docs',
        name: 'Docs',
        description: 'The ChatOSS documentation: how the OS works and how to build and publish .aip apps.',
        version: '1.0',
        dockSide: 'right',
        dataFiles: [],
        capabilities: [],
    },
];

export const descriptorFor = (module: string): AppDescriptor | undefined =>
    APP_DESCRIPTORS.find((descriptor) => descriptor.module === module);

// ── Built-in services (headless-answerable platform services) ────────────────
// A built-in SERVICE is like a built-in app but never appears in the dock: it
// is ALWAYS available, and the app-to-app runtime (lib/appToAppApi.ts) boots it
// HEADLESS whenever another app calls its exported APIs. The Agent Engine
// (com.chatoss.engine) is the first: the platform agent engine that Code,
// Create, Term Coder, and any coding app plug into via
// window.chatoss.apps.call('com.chatoss.engine', …) instead of each
// reimplementing ~5-8k lines of agent-loop code. The raw primitives
// (chat.runTurn, terminal, files) stay as the escape hatch for custom
// orchestrators.
export interface BuiltInService {
    /** The service's app id (what callers name in apiRequests + apps.call). */
    id: string;
    name: string;
    description: string;
    version: string;
    /** The service's manifest (builtIn: true — pre-approved, permanent).
     *  Async: the manifest is parsed from the bundled app.json on first use. */
    manifest: () => Promise<AppManifest>;
    /** The service app's folder, in the shape the sandbox runtime mounts.
     *  Async: the bundled files load lazily (Vite ?raw imports). */
    folder: () => Promise<AppFolder>;
}

export const BUILT_IN_SERVICES: BuiltInService[] = [
    {
        id: ENGINE_SERVICE_ID,
        name: 'Agent Engine',
        description:
            'The platform agent engine: one battle-tested coding-agent loop (modes, multi-round tool loop, verify gate, compaction) that Code, Create, Term Coder, and any coding app plug into via the app-to-app API.',
        version: '1.0.0',
        manifest: engineServiceManifest,
        folder: engineServiceFolder,
    },
];

/** Look up a built-in service by app id (undefined for dock apps + externals). */
export const builtInServiceFor = (appId: string): BuiltInService | undefined =>
    BUILT_IN_SERVICES.find((service) => service.id === appId);

/** Build an AppManifest from a built-in AppDescriptor. Built-ins are
 *  pre-approved (builtIn: true) and declare their global store contributions. */
export const manifestForDescriptor = (descriptor: AppDescriptor): AppManifest => ({
    id: `com.chatoss.${descriptor.module}`,
    name: descriptor.name,
    version: descriptor.version,
    description: descriptor.description,
    entry: 'index.html',
    builtIn: true,
    module: descriptor.module,
    capabilities: descriptor.capabilities ?? [],
    dataStoreRequests: descriptor.dataStoreRequests ?? [],
    toolsStoreRequests: descriptor.toolsStoreRequests ?? [],
    scopedDataKeys: descriptor.scopedDataKeys ?? [],
    scopedTools: [],
    system: descriptor.system,
    dockSide: descriptor.dockSide,
    dataFiles: descriptor.dataFiles,
    exportNote: descriptor.exportNote,
});

/** Which dock side an app renders on ('left' default). */
export const dockSideOf = (module: string): 'left' | 'right' => descriptorFor(module)?.dockSide ?? 'left';

/** Right-side (utility) apps are PINNED: always in the dock, icon-only. */
export const isDockPinned = (module: string): boolean => dockSideOf(module) === 'right';

// ── Install state ────────────────────────────────────────────────────────────

export interface InstalledApp {
    /** A built-in section id ('code', 'kanban', …) OR an external app id
     *  ('com.example.notepad'). External entries carry origin: 'external'. */
    module: string;
    dockVisible: boolean;
    installedAt: number;
    /** Where the app came from. Absent/'builtin' = ships inside ChatOSS
     *  (permanent); 'external' = installed from a .aip file (deletable). */
    origin?: 'builtin' | 'external';
    /** External apps only: display name + icon data URL for the dock and the
     *  Apps manager (the heavy file payload lives in lib/externalApps.ts). */
    name?: string;
    icon?: string;
}

const REGISTRY_KEY = 'chatoss.apps.v1';

interface RegistryFile {
    installed: InstalledApp[];
}

const defaultRegistry = (): InstalledApp[] =>
    APP_DESCRIPTORS.map((descriptor) => ({
        module: descriptor.module,
        dockVisible: true,
        installedAt: Date.now(),
    }));

const loadRegistry = (): InstalledApp[] => {
    try {
        const raw = localStorage.getItem(REGISTRY_KEY);
        if (!raw) return defaultRegistry();
        const parsed = JSON.parse(raw) as RegistryFile;
        if (!Array.isArray(parsed?.installed)) return defaultRegistry();
        // Keep built-ins the current build knows about, plus every external
        // (.aip-installed) entry — externals are re-verified against their
        // stored records when initExternalApps() runs.
        const known = parsed.installed.filter((app) => descriptorFor(app.module) || app.origin === 'external');
        // 🔴 Built-ins are permanent: EVERY descriptor must be present. This both
        // self-installs built-ins added in later releases AND heals a registry
        // written by an older build that allowed uninstalling them (the legacy
        // `uninstalled` list is deliberately ignored). Only dockVisible is the
        // user's to change for built-ins — and pinned (right-side) apps heal to
        // visible even if an older build let the user hide them.
        const missing = APP_DESCRIPTORS.filter(
            (descriptor) => !known.some((app) => app.module === descriptor.module),
        );
        return [
            ...known.map((app) => (isDockPinned(app.module) && !app.dockVisible ? { ...app, dockVisible: true } : app)),
            ...missing.map((descriptor) => ({
                module: descriptor.module,
                dockVisible: true,
                installedAt: Date.now(),
            })),
        ];
    } catch {
        return defaultRegistry();
    }
};

let installed: InstalledApp[] = loadRegistry();
const listeners = new Set<() => void>();

const persist = (): void => {
    try {
        localStorage.setItem(REGISTRY_KEY, JSON.stringify({ installed }));
    } catch {
        // registry is small; a failed write just loses install-state edits
    }
};

// Write the healed registry straight back so stored state matches what the OS
// actually runs (drops the legacy `uninstalled` key, materializes re-added
// built-ins) — otherwise the heal would only live in memory until the first
// user mutation.
persist();

const notify = (): void => {
    installed = [...installed];
    persist();
    for (const listener of listeners) listener();
};

export const subscribeAppRegistry = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
};

// Cross-window sync (Phase 4 ③): reload the registry from its localStorage
// backing (another window changed dock visibility) and re-render. Install/
// uninstall of EXTERNAL apps is SQLite-backed and syncs via the 'externalApps'
// bus, which reconciles the registry from records; this bus covers the
// registry-only change (dock hide/show). Reload never re-persists (avoids a
// write echo) — it only refreshes the in-memory list + notifies listeners.
export const reloadAppRegistry = (): void => {
    installed = loadRegistry();
    for (const listener of listeners) listener();
    // Another window may have hidden/shown a superseding app.
    void refreshSupersedes();
};

onSingletonChanged('appRegistry', reloadAppRegistry);

export const installedApps = (): InstalledApp[] => installed;

/** React hook: the installed-apps list (re-renders on install/visibility changes). */
export const useInstalledApps = (): InstalledApp[] =>
    useSyncExternalStore(subscribeAppRegistry, installedApps, installedApps);

export const isAppInstalled = (module: string): boolean => installed.some((app) => app.module === module);

export const setAppDockVisible = (module: string, dockVisible: boolean): void => {
    // Pinned (right-side/utility) apps are always in the dock — refuse hides.
    if (isDockPinned(module) && !dockVisible) return;
    const app = installed.find((entry) => entry.module === module);
    if (!app || app.dockVisible === dockVisible) return;
    app.dockVisible = dockVisible;
    notify();
    // Hiding a superseding app un-supersedes its built-in (and re-showing it
    // supersedes again) — that hide IS the user's escape hatch, so the resolved
    // state has to follow it.
    void refreshSupersedes();
    broadcastSingleton('appRegistry');
};

/** True when this app can be deleted: ONLY apps installed from a .aip file
 *  (origin 'external'). Every built-in (all of APP_DESCRIPTORS) is permanent
 *  and always returns false. */
export const isAppDeletable = (module: string): boolean => {
    const app = installed.find((entry) => entry.module === module);
    return app?.origin === 'external';
};

/** Add or refresh the dock entry for a .aip-installed app. The heavy payload
 *  (files) lives in lib/externalApps.ts — the registry keeps what the dock
 *  renders: id, name, icon, visibility. */
export const registerExternalApp = (app: { id: string; name: string; icon?: string }): void => {
    const existing = installed.find((entry) => entry.module === app.id);
    if (existing) {
        existing.name = app.name;
        existing.icon = app.icon;
        existing.origin = 'external';
    } else {
        installed = [
            ...installed,
            {
                module: app.id,
                dockVisible: true,
                installedAt: Date.now(),
                origin: 'external',
                name: app.name,
                icon: app.icon,
            },
        ];
    }
    notify();
    // A fresh install (or a reconciled record at boot) may claim a built-in.
    void refreshSupersedes();
};

/** Remove a .aip-installed app's dock entry (built-ins always refuse). Called
 *  by lib/externalApps.ts uninstall — use that, not this, to remove an app. */
export const unregisterExternalApp = (id: string): boolean => {
    if (!isAppDeletable(id)) return false;
    installed = installed.filter((app) => app.module !== id);
    notify();
    // The app may have been superseding a built-in — uninstalling MUST bring the
    // built-in back (see the supersede section below).
    void refreshSupersedes();
    return true;
};

// ── Superseding a built-in app ───────────────────────────────────────────────
// A .aip app may declare `"supersedes": ["code"]` to REPLACE a built-in dock
// app (the whole ".aip conversions of the built-in apps" program depends on it:
// installing the .aip Code app must not leave the user with two "Code" pills).
// This section resolves the manifests' claims into the state the dock and the
// section router read.
//
// 🔴 THREE INVARIANTS, in order of importance:
//   1. REVERSIBLE. A claim only takes effect while the claiming app is
//      INSTALLED and DOCK-VISIBLE. Uninstalling it, or hiding it from the dock,
//      restores the built-in immediately. A user can never lose access to a
//      working app because an install went wrong — hiding the replacement is
//      the escape hatch, and it needs no special UI.
//   2. DETERMINISTIC. Two apps claiming the same built-in is not an error: the
//      EARLIEST-INSTALLED claim wins (ties broken by app id), so a later
//      install can never silently steal a slot the user already lives in. The
//      losers are reported in `alsoClaimedBy` so the Apps manager can say so.
//   3. NEVER TRUSTS THE RECORD. Unknown / illegal module ids are dropped
//      (supersedeClaimsOf) rather than throwing — a record written by an older
//      build must degrade to "supersedes nothing", never to a broken dock.

/** One installed app's supersede claim, in the shape the resolver needs. */
export interface SupersedeClaim {
    appId: string;
    appName: string;
    /** Legal built-in module ids this app claims (already filtered). */
    modules: AppSection[];
    /** Install timestamp — the tie-breaker when two apps claim one built-in. */
    installedAt: number;
    /** false while the user has hidden the app from the dock: a hidden
     *  superseder does NOT supersede (invariant 1). */
    dockVisible: boolean;
}

/** A built-in that is currently replaced by a .aip app. */
export interface SupersededBuiltIn {
    /** The built-in dock module being replaced ('code', 'kanban', …). */
    module: AppSection;
    /** The .aip app replacing it. */
    appId: string;
    appName: string;
    /** Other installed apps that also claim this built-in and lost the tie. */
    alsoClaimedBy: string[];
}

/** Resolve supersede claims into the superseded-built-ins state. PURE — the
 *  whole rule lives here and is tested directly (see appToAppApi.test.ts). */
export const resolveSupersedeState = (claims: SupersedeClaim[]): SupersededBuiltIn[] => {
    const byModule = new Map<AppSection, SupersedeClaim[]>();
    for (const claim of claims) {
        if (!claim.dockVisible) continue; // invariant 1: hidden = not superseding
        for (const module of claim.modules) {
            const list = byModule.get(module) ?? [];
            list.push(claim);
            byModule.set(module, list);
        }
    }
    const resolved: SupersededBuiltIn[] = [];
    for (const [module, contenders] of byModule) {
        // Invariant 2: earliest install wins, app id breaks ties.
        const ordered = [...contenders].sort(
            (a, b) => a.installedAt - b.installedAt || a.appId.localeCompare(b.appId),
        );
        const winner = ordered[0];
        resolved.push({
            module,
            appId: winner.appId,
            appName: winner.appName,
            alsoClaimedBy: ordered.slice(1).map((claim) => claim.appId),
        });
    }
    // Stable order so the snapshot only changes when the STATE changes.
    return resolved.sort((a, b) => a.module.localeCompare(b.module));
};

let superseded: SupersededBuiltIn[] = [];

/** Serialized resolution — used to skip a no-op notify (the hook's snapshot must
 *  stay referentially stable when nothing actually changed). */
const supersedeKey = (state: SupersededBuiltIn[]): string =>
    state.map((entry) => `${entry.module}<${entry.appId}[${entry.alsoClaimedBy.join('|')}]`).join(',');

/** Which built-ins are currently superseded, and by which app. Synchronous —
 *  the dock and the section router read it during render. */
export const supersededBuiltIns = (): SupersededBuiltIn[] => superseded;

/** The app replacing this built-in module, or null when it isn't superseded. */
export const supersederOf = (module: string): SupersededBuiltIn | null =>
    superseded.find((entry) => entry.module === module) ?? null;

/** Is this built-in module currently replaced by a .aip app? (The dock hides a
 *  superseded built-in; the section router redirects its slot.) */
export const isBuiltInSuperseded = (module: string): boolean => supersederOf(module) !== null;

/** React hook: the superseded-built-ins state (re-renders on install /
 *  uninstall / dock-visibility changes). */
export const useSupersededBuiltIns = (): SupersededBuiltIn[] =>
    useSyncExternalStore(subscribeAppRegistry, supersededBuiltIns, supersededBuiltIns);

/** Re-resolve supersede state from the installed external apps' manifests.
 *
 *  Async only because externalApps is imported LAZILY: it imports this module
 *  (for registerExternalApp), so a static import here would be a real cycle.
 *  Every mutation path that can change the answer calls this — install,
 *  uninstall, dock-visibility, cross-window reload — and it notifies listeners
 *  ONLY when the resolved state actually changed (so it can't loop with
 *  notify()). */
export const refreshSupersedes = async (): Promise<void> => {
    let claims: SupersedeClaim[] = [];
    try {
        const { externalApps } = await import('./externalApps');
        claims = externalApps().map((record) => {
            const entry = installed.find((app) => app.module === record.id);
            return {
                appId: record.id,
                appName: record.manifest.name,
                modules: supersedeClaimsOf(record.manifest),
                installedAt: record.installedAt,
                // 🔴 No registry entry = not in the dock at all, so it does NOT
                // supersede: hiding a built-in behind an app the dock isn't
                // rendering would leave the user with neither.
                dockVisible: entry ? entry.dockVisible !== false : false,
            };
        });
    } catch {
        // Store unavailable (early boot / preview) — treat as "nothing claims
        // anything" rather than stranding the built-ins.
        claims = [];
    }
    const next = resolveSupersedeState(claims);
    if (supersedeKey(next) === supersedeKey(superseded)) return;
    superseded = next;
    for (const listener of listeners) listener();
};
