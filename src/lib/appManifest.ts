// The .aip v2 app manifest — the single typed definition shared by the app
// runtime, the approval UI, the Apps manager, and the future Create app.
//
// Every .aip app ships an app.json that conforms to AppManifest. Built-in apps
// set builtIn: true (auto-approved, no prompts). External apps leave it false
// (or absent) and every capability they request triggers an approval prompt
// citing the what/why declared here.
//
// This replaces/extends AppDescriptor in appRegistry.ts: a descriptor describes
// a built-in module's identity + data ownership; a manifest adds the OS-level
// capability declarations (data store requests, tool store requests, terminal/
// file/chat capabilities) that the approval system and the bridge enforce.
//
// See docs/architecture.md for the full contract.

import type { AppSection } from '../components/SectionSwitcher';
// The valid-capability list is derived from the capability registry (SSOT).
// capabilities.ts imports only TYPES from this file, so there is no runtime cycle.
import { ALL_CAPABILITIES } from './capabilities';
// Background tasks reuse the Auto app's trigger shape (auto/types is a pure,
// import-free module, so there's no cycle). See docs/native-surfaces-phase3-*.
import type { AutoTrigger } from '../auto/types';

// ── Capabilities ─────────────────────────────────────────────────────────────
// An app declares which OS capabilities it wants to use. Each is approval-gated
// for external apps; built-ins are pre-approved for everything they declare.
export type AppCapability =
    | 'terminal' // run commands on the local PC terminal (full machine access)
    | 'chatApi' // invoke the ChatOSS chat/tool-call/agent engine
    | 'fileDrop' // accept drag-and-drop file import into the app window
    | 'fileAccess' // native-dialog file read/write/save (distinct from fileDrop)
    | 'webSearch' // search + fetch the live web (web_search/web_fetch in chat turns, and the window.chatoss.web API)
    | 'webview' // open a real web-content window (window.chatoss.webview.open) restricted, at the OS level, to the manifest's webviewAllowlist
    | 'notifications' // show OS notifications (window.chatoss.notifications.send) — prompt-gated on first use
    | 'clipboardRead' // read the system clipboard (window.chatoss.clipboard.readText) — silent; toggle in the app's Permissions
    | 'clipboardWrite' // write text to the system clipboard (window.chatoss.clipboard.writeText) — silent; toggle in Permissions
    | 'hostHttp' // HTTP requests (no CORS) to the manifest's httpAllowlist domains (window.chatoss.http.request) — allowlist-gated + Rust SSRF guard
    | 'globalShortcut' // register system-wide keyboard shortcuts from the manifest's `shortcuts` list (window.chatoss.shortcuts) — prompt-gated per accelerator
    | 'openExternal' // open a URL in the user's default browser / mail client (window.chatoss.openExternal.open) — http/https bounded to openExternalAllowlist + mailto, enforced in Rust
    | 'background' // run scheduled background tasks (declared in `backgroundTasks`) while the app's window is closed but ChatOSS is open — window.chatoss.background.onTask; prompt-gated + install-disclosed
    | 'documents' // generate real office/image documents (PDF/DOCX/XLSX/PPTX/JPG/PNG) via window.chatoss.documents.generate — declare-only; the OS builds the bytes
    | 'boards' // read the user's Kanban boards and create/move/update cards + columns (window.chatoss.boards.list/get/moveCard/updateCard/createCard/createColumn) — declare-only; reads/writes the same store the Kanban section uses
    | 'sqlite' // the app's own private SQLite databases (window.chatoss.db.open/exec/query/close) — declare-only; files live under <app-data-dir>/app-dbs/<app-id>/
    | 'appInstall' // package and install another .aip app into the OS from a folder the app picked (window.chatoss.appInstall.install) — prompt-gated escalation; the installed app's own disclosure still shows
    | 'preview' // mount a sandboxed live preview of an app folder the app picked, with the full bridge injected (window.chatoss.preview.launch/close/reload) — prompt-gated; the previewed app's own manifest bounds its capabilities
    | 'proposeTask' // propose follow-up tasks as dismissible Start chips in the host UI (window.chatoss.proposeTask.propose) — declare-only; the chip is inert until the user clicks Start
    | 'secrets' // store/read its OWN secrets (server keys, tokens) in the OS keychain (window.chatoss.secrets.set/get/delete/list) — declare-only; per-app namespaced, never readable by other apps
    | 'mcp' // be an MCP client on the OS substrate (window.chatoss.mcp.httpRequest/stdioStart/stdioRequest/stdioNotify/stdioStop) — prompt-gated per server host / command prefix
    // ── Drive (docs/drive-design.md §4) ──────────────────────────────────────
    | 'drive' // read/write files in its OWN ChatOSS-managed storage container (window.chatoss.drive.list/stat/readFile/writeFile/mkdir/move/copy/remove/usage/onChanged) — declare-only, like sqlite/scopedData: no machine access, no network, backup-eligible when cloud backup ships. exportTo/importFrom (crossing onto the user's real disk) additionally require `fileAccess`.
    | 'driveShared'; // the SAME drive.* calls against the cross-app `_shared/…` space (window.chatoss.drive with a '_shared/' path) — prompt-gated, because it is the one drive path other apps' containers can see too

// ── Store requests ────────────────────────────────────────────────────────────
// When an app wants to ADD to a global store, it declares what and why. The
// approval prompt shows these to the user. Built-in apps declare them too (for
// documentation) but are pre-approved.

export interface DataStoreRequest {
    /** The global data key this app wants to write (e.g. "myapp.notes"). */
    key: string;
    /** Human description of what the key holds. */
    what: string;
    /** Human explanation of why the app needs to share it globally. */
    why: string;
}

export interface ToolsStoreRequest {
    /** The tool name this app wants to register globally. */
    toolName: string;
    /** Human description of what the tool does. */
    description: string;
    /** Human explanation of why it should be available to all chats. */
    why: string;
}

// ── App-to-app API declarations ──────────────────────────────────────────────
// An app EXPORTS functions other apps can call (apiExports) and REQUESTS access
// to other apps' APIs (apiRequests). Both are disclosed + approved at
// install/update — zero runtime prompts. The host enforces both directions:
// a caller can only reach methods the target exported, and only APIs the
// caller declared it wants.

export interface ApiExportDecl {
    /** The exported function name (e.g. "getBoards"). Must be a valid JS
     *  identifier-ish name (^[a-zA-Z_][a-zA-Z0-9_]*$). */
    name: string;
    /** Human description (shown at install + used as the global tool's
     *  description for agents). */
    description: string;
    /** Optional JSON-schema-ish params shape (documentation for callers). */
    params?: Record<string, unknown>;
    /** Human explanation of why the app exports it. */
    why: string;
}

export interface ApiRequestDecl {
    /** The app id whose API this app wants to call (e.g. "com.chatoss.kanban"),
     *  or `"*"` (API_WILDCARD) — the BROADEST grant in the system: the app may
     *  call the exported API of ANY installed app or built-in service. Reserved
     *  for developer tools (the API Explorer) that document and exercise other
     *  apps' APIs and therefore cannot name their targets at install time. It is
     *  disclosed unmistakably at install (see describeApiRequest). */
    appId: string;
    /** Which exported methods it wants to call. Absent/empty — or `["*"]` — =
     *  any method the target exports. */
    methods?: string[];
    /** Optional minimum target version (the target manifest's `version` is the
     *  API version). 🔴 ENFORCED at call time by lib/appToAppApi.ts: a call to
     *  an older installed/bundled version is refused with an error naming both
     *  the required and the installed version. Dotted-numeric ("1.2", "2.0.1");
     *  meaningless — and rejected by validateManifest — on a `"*"` request. */
    minVersion?: string;
    /** Human explanation of why the app needs it. Required, and load-bearing for
     *  a `"*"` request: it is the only app-authored justification the user sees
     *  for the broadest grant in the system. */
    why: string;
}

/** The wildcard `apiRequests` appId: "any installed app or built-in service".
 *  🔴 The broadest grant in the system — install-time consent only (the
 *  app-to-app model has no runtime prompts), so its disclosure line has to be
 *  unmistakable. See describeApiRequest. */
export const API_WILDCARD = '*';

/** The apiRequests entry that governs calls to `targetAppId`, or undefined when
 *  the app declared none. An exact appId entry WINS over a `"*"` entry, so an
 *  app can hold the wildcard and still pin/describe one named app precisely. */
export const apiRequestFor = (manifest: AppManifest, targetAppId: string): ApiRequestDecl | undefined => {
    const requests = manifest.apiRequests ?? [];
    return requests.find((req) => req.appId === targetAppId) ?? requests.find((req) => req.appId === API_WILDCARD);
};

/** Does `manifest`'s apiRequests declaration permit calling `method` on
 *  `targetAppId`?
 *
 *  🔴 THE ONE PLACE the apiRequests rule lives. The bridge's apps.call guard
 *  (appBridge.ts) and the host router (appToAppApi.ts) both call this so a
 *  wildcard/method rule can never be enforced two different ways. Version pins
 *  are NOT checked here (the target's version isn't known at this layer) —
 *  satisfiesMinVersion does that at call time, where the target manifest is
 *  resolved.
 *
 *  Precedence: an exact appId entry wins over the wildcard, so an app can
 *  declare `"*"` broadly and still be described precisely for the app it names. */
export const apiRequestAllows = (manifest: AppManifest, targetAppId: string, method: string): boolean => {
    const request = apiRequestFor(manifest, targetAppId);
    if (!request) return false;
    const methods = request.methods ?? [];
    if (methods.length === 0 || methods.includes(API_WILDCARD)) return true;
    return methods.includes(method);
};

/** The install-disclosure line for one apiRequests entry. Lives here (with the
 *  rule) rather than in capabilities.ts so the wildcard can never be disclosed
 *  as the bland `Call the API of "*"`. Pure — no imports, safe to call from
 *  capabilities.ts's installDisclosureLines. */
export const describeApiRequest = (req: ApiRequestDecl): { title: string; detail: string; risk: 'low' | 'medium' | 'high' } => {
    const methods = req.methods ?? [];
    const anyMethod = methods.length === 0 || methods.includes(API_WILDCARD);
    if (req.appId === API_WILDCARD) {
        return {
            title: 'Can call the exported API of ANY installed app',
            detail: `${anyMethod ? 'Every method' : `Methods: ${methods.join(', ')}`} of every app you have installed, plus built-in services — approved once, here, with no further prompts. ${req.why}`,
            risk: 'high',
        };
    }
    return {
        title: `Call the API of "${req.appId}"`,
        detail: `${anyMethod ? '' : `Methods: ${methods.join(', ')}. `}${req.minVersion ? `Requires v${req.minVersion} or newer. ` : ''}${req.why}`,
        risk: 'medium',
    };
};

// ── Versioning ───────────────────────────────────────────────────────────────
// The target manifest's `version` IS its API version (docs/app-to-app-api-design.md
// §2). A caller may pin `minVersion` on an apiRequests entry; the host refuses
// calls to an older target. Comparison is dotted-numeric, left to right, with
// missing segments read as 0 ("1.2" === "1.2.0"); a leading "v" and any
// prerelease suffix ("1.2.0-beta.3") are ignored — the pin is a floor, not a
// semver range solver, and a prerelease of the pinned version counts as meeting it.

/** Numeric segments of a version string ("v1.2.0-beta" → [1, 2, 0]). */
const versionSegments = (version: string): number[] =>
    version
        .trim()
        .replace(/^v/i, '')
        .split('-')[0]
        .split('.')
        .map((part) => {
            const n = Number.parseInt(part, 10);
            return Number.isFinite(n) ? n : 0;
        });

/** Compare two app versions: <0 if a is older, 0 if equal, >0 if a is newer. */
export const compareAppVersions = (a: string, b: string): number => {
    const left = versionSegments(a);
    const right = versionSegments(b);
    for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
        const diff = (left[i] ?? 0) - (right[i] ?? 0);
        if (diff !== 0) return diff < 0 ? -1 : 1;
    }
    return 0;
};

/** Does `version` meet a `minVersion` pin? (An absent/blank pin always does.) */
export const satisfiesMinVersion = (version: string, minVersion?: string): boolean =>
    !minVersion || !minVersion.trim() || compareAppVersions(version, minVersion) >= 0;

/** A version-pin shape validateManifest accepts: dotted-numeric, optional
 *  leading "v", optional prerelease suffix. */
const VERSION_PIN_RE = /^v?\d+(\.\d+)*(-[0-9A-Za-z.]+)*$/;

// ── Background tasks ───────────────────────────────────────────────────────────
// A `background`-capable app declares a bounded set of tasks it may run while its
// window is closed (but ChatOSS is open). The declared set is the ceiling — app JS
// can't invent a new schedule at runtime (same shape as shortcuts/allowlists). The
// host scheduler fires a due task by mounting the app headless and invoking the
// handler it registered via window.chatoss.background.onTask(taskId). Trigger reuses
// the Auto app's AutoTrigger (interval floored at 5 min by computeNextRunAt).

export interface BackgroundTaskDecl {
    /** Unique id within this app. The runtime passes it to background.onTask so one
     *  handler can branch across several tasks. */
    id: string;
    /** Human label for the Activity view + the consent prompt (defaults to the id). */
    name?: string;
    /** Optional one-line description of what the task does. */
    description?: string;
    /** When the task fires. `manual` = runNow only (no schedule). */
    trigger: AutoTrigger;
}

/** Max background tasks one app may declare (a conservative ceiling — Phase 3 §6). */
export const MAX_BACKGROUND_TASKS_PER_APP = 8;

// ── Floating app windows (the `window` block) ────────────────────────────────
// By DEFAULT an .aip app opens INSIDE the main ChatOSS window: AppRuntimeView
// mounts it over the section content and the bottom app dock stays visible. An
// app whose whole point is to be small and always to hand (a terminal, a
// calculator, a clock) can declare `"window": { "floating": true, … }` and its
// dock pill then opens it as its OWN OS window — dock-free, sized by the
// manifest, optionally always-on-top — like a Terminal window on a Mac.
//
// 🔴 STRICTLY OPT-IN, and NOT a capability. An app window is a full ChatOSS
// shell window (label main-app-N) whose only content is the SAME sandboxed
// `allow-scripts` iframe the app gets inline, driven by the SAME bridge with the
// SAME declared capabilities. Moving an app to its own window grants it nothing
// — which is why there is no `window` capability to approve: the geometry is
// presentation, and the app's reach is still whatever `capabilities` says.
// A manifest with NO `window` block behaves exactly as it does today.

/** The manifest's `window` block: how (and whether) this app opens as its own
 *  floating OS window. Every field except `floating` is optional and has a
 *  documented default (see resolveAppWindow). */
export interface AppWindowDecl {
    /** true = the app opens in its own floating window instead of the main
     *  window's app area (and that window renders NO app dock). false = the
     *  normal inline behaviour, stated explicitly. Required. */
    floating: boolean;
    /** Initial logical width in px (APP_WINDOW_MIN_DIM…APP_WINDOW_MAX_DIM). */
    width?: number;
    /** Initial logical height in px (APP_WINDOW_MIN_DIM…APP_WINDOW_MAX_DIM). */
    height?: number;
    /** Smallest logical width the user may resize to. Must be ≤ `width`. */
    minWidth?: number;
    /** Smallest logical height the user may resize to. Must be ≤ `height`. */
    minHeight?: number;
    /** Float above every other window (macOS/Windows honour it; a Wayland
     *  compositor may ignore it). Default false. */
    alwaysOnTop?: boolean;
    /** Keep the OS title bar / border (macOS: the traffic lights). Default
     *  true — an undecorated window has no system close button, so the app's
     *  own titlebar × is the only way out of it. */
    decorations?: boolean;
    /** May the user resize it? Default true. */
    resizable?: boolean;
    /** Hide from the Windows taskbar / Linux window list. NO-OP on macOS
     *  (tao has no implementation there). Default false. */
    skipTaskbar?: boolean;
    /** OS window title (defaults to the app's `name`). */
    title?: string;
}

/** Smallest floating-window dimension we accept. Below this the app's own
 *  titlebar (name + close ×) cannot render, so the window would be unusable —
 *  and, undecorated, inescapable. */
export const APP_WINDOW_MIN_DIM = 200;
/** Largest floating-window dimension we accept (bigger than any real display;
 *  the point is to reject nonsense, not to guess the monitor). */
export const APP_WINDOW_MAX_DIM = 8000;
/** Longest OS window title we accept. */
export const APP_WINDOW_MAX_TITLE = 120;
/** Defaults for every optional field of the `window` block. */
export const DEFAULT_APP_WINDOW_WIDTH = 720;
export const DEFAULT_APP_WINDOW_HEIGHT = 480;
export const DEFAULT_APP_WINDOW_MIN_WIDTH = 320;
export const DEFAULT_APP_WINDOW_MIN_HEIGHT = 240;

/** A `window` block with every optional field resolved — what the window
 *  actually gets built with. */
export interface ResolvedAppWindow {
    width: number;
    height: number;
    minWidth: number;
    minHeight: number;
    alwaysOnTop: boolean;
    decorations: boolean;
    resizable: boolean;
    skipTaskbar: boolean;
    title: string;
}

const clampDim = (value: number): number =>
    Math.min(APP_WINDOW_MAX_DIM, Math.max(APP_WINDOW_MIN_DIM, Math.round(value)));

const numberOr = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const boolOr = (value: unknown, fallback: boolean): boolean =>
    typeof value === 'boolean' ? value : fallback;

/** Resolve a (possibly partial, possibly junk) `window` block into the geometry
 *  a window is really built with. 🔴 NEVER throws and never trusts the record:
 *  validateManifest rejects a bad block at install, but a record written by an
 *  older build — or hand-edited on disk — must degrade to sane geometry, never
 *  to a 1×1 always-on-top window with no way to close it. Out-of-range numbers
 *  are CLAMPED here (and again in Rust, which is the real boundary). */
export const resolveAppWindow = (decl: AppWindowDecl | undefined, appName: string): ResolvedAppWindow => {
    const width = clampDim(numberOr(decl?.width, DEFAULT_APP_WINDOW_WIDTH));
    const height = clampDim(numberOr(decl?.height, DEFAULT_APP_WINDOW_HEIGHT));
    const rawTitle = typeof decl?.title === 'string' ? decl.title.trim() : '';
    return {
        width,
        height,
        // A min larger than the initial size would make the window open bigger
        // than the app asked for, so the min never exceeds the size.
        minWidth: Math.min(width, clampDim(numberOr(decl?.minWidth, DEFAULT_APP_WINDOW_MIN_WIDTH))),
        minHeight: Math.min(height, clampDim(numberOr(decl?.minHeight, DEFAULT_APP_WINDOW_MIN_HEIGHT))),
        alwaysOnTop: boolOr(decl?.alwaysOnTop, false),
        decorations: boolOr(decl?.decorations, true),
        resizable: boolOr(decl?.resizable, true),
        skipTaskbar: boolOr(decl?.skipTaskbar, false),
        title: (rawTitle || appName || 'App').slice(0, APP_WINDOW_MAX_TITLE),
    };
};

/** The resolved floating-window geometry for this manifest, or null when the
 *  app opens INLINE (no `window` block, `floating: false`, a junk block, or a
 *  `supersedes` claim — a superseding app owns a built-in's section slot in the
 *  main window and therefore cannot float).
 *
 *  🔴 THE ONE PLACE the "does this app open in its own window?" rule lives:
 *  the dock routing, the runtime view's window chrome and the Rust command all
 *  ask this (Rust re-derives it from the INSTALLED manifest, never from an
 *  argument), so a floating declaration can never be read two different ways. */
export const floatingWindowSpecOf = (manifest: AppManifest): ResolvedAppWindow | null => {
    const decl = manifest.window;
    if (!decl || typeof decl !== 'object' || Array.isArray(decl)) return null;
    if (decl.floating !== true) return null;
    if (supersedeClaimsOf(manifest).length > 0) return null;
    return resolveAppWindow(decl, manifest.name);
};

/** Does this manifest ask to open in its own floating window? */
export const opensInOwnWindow = (manifest: AppManifest): boolean => floatingWindowSpecOf(manifest) !== null;

// ── Scoped declarations ──────────────────────────────────────────────────────
// Keys/tools the app keeps PRIVATE — never enter the global stores, never
// readable by other apps. No approval needed (they're internal).

// ── The manifest ─────────────────────────────────────────────────────────────

export interface AppManifest {
    /** Unique app id (e.g. "com.chatoss.kanban" for built-ins, "com.example.myapp" for external). */
    id: string;
    /** Display name shown in the dock / Apps manager / approval prompts. */
    name: string;
    /** App version string (free-form, recorded not compared). */
    version: string;
    /** One-line description. */
    description: string;
    /** Entry point HTML file. Optional in app.json — defaults to "index.html". */
    entry: string;

    /** true = built-in ChatOSS app (pre-approved, permanent, no prompts).
     *  false/absent = external app (every capability triggers approval). */
    builtIn?: boolean;

    /** For built-in apps: the dock section module this app binds to.
     *  Absent for external apps (they have their own runtime via the app loader). */
    module?: AppSection;

    /** OS capabilities the app requests. Each is approval-gated for external apps. */
    capabilities: AppCapability[];

    /** Domains a "webview" app may open + navigate to. The OS enforces this list
     *  (Rust on_navigation) as a hard firewall: any navigation to a host not on
     *  the list is blocked, so the allowlist is the real security boundary — app
     *  JS cannot widen it. Each entry is a bare host ("wikipedia.org"); subdomains
     *  match ("en.wikipedia.org" is allowed by "wikipedia.org"). Ignored unless the
     *  "webview" capability is declared. */
    webviewAllowlist?: string[];

    /** Domains a "hostHttp" app may make HTTP requests to (no CORS). Enforced IN
     *  RUST (`http_request`): the request's host must match this list (bare host,
     *  subdomains match) AND resolve to a public IP — an SSRF guard blocks
     *  loopback / private / link-local / cloud-metadata addresses even if a listed
     *  domain resolves to one, and redirects are not followed. App JS cannot widen
     *  it. Ignored unless the "hostHttp" capability is declared. */
    httpAllowlist?: string[];

    /** Accelerators a "globalShortcut" app may register (e.g. ["CmdOrCtrl+Shift+K"]).
     *  The app can register ONLY accelerators on this list; the first registration of
     *  each prompts the user (a system-wide hotkey fires even when the app isn't
     *  focused). Ignored unless the "globalShortcut" capability is declared. */
    shortcuts?: string[];

    /** Command prefixes (first tokens, e.g. ["git", "ls", "grep", "npm"]) a
     *  "terminal" app declares it will run. Declared prefixes are disclosed and
     *  approved at install/update — terminal.exec/spawn then run them WITHOUT a
     *  per-command prompt. Any command whose first token is NOT on this list
     *  still prompts at runtime (scoped to that prefix, "Allow always" persists).
     *  Optional — an app that declares nothing prompts for every prefix. Ignored
     *  unless the "terminal" capability is declared. */
    terminalCommandPrefixes?: string[];

    /** Hosts an "openExternal" app may open in the user's default browser (http/https;
     *  subdomains match). Enforced IN RUST (`open_external`): the scheme must be
     *  http/https/mailto (never file:// or a bare path), and for http/https the host
     *  must be on this list. App JS cannot widen it. Optional — an app that only opens
     *  mailto: links (which always work) needs no hosts. Ignored unless "openExternal"
     *  is declared. */
    openExternalAllowlist?: string[];

    /** Background tasks a "background" app may run on a schedule (or via runNow)
     *  while its window is closed. The declared list is the ceiling — the host
     *  scheduler only ever fires ids from here. Required (non-empty) WITH the
     *  "background" capability; ignored without it. */
    backgroundTasks?: BackgroundTaskDecl[];

    /** Keys the app wants to write to the Global Data Store (with what/why). */
    dataStoreRequests: DataStoreRequest[];
    /** Tools the app wants to register in the Global Tools Store (with what/why). */
    toolsStoreRequests: ToolsStoreRequest[];

    /** Functions this app EXPORTS for other apps to call (approved at
     *  install/update; also become global tools callable by any agent). */
    apiExports?: ApiExportDecl[];
    /** Other apps' APIs this app wants to CALL (approved at install/update —
     *  zero runtime prompts). */
    apiRequests?: ApiRequestDecl[];

    /** Private data keys scoped to this app (never shared globally). */
    scopedDataKeys: string[];
    /** Private tool names scoped to this app (never shared globally). */
    scopedTools: string[];

    /** Built-in dock apps this .aip app REPLACES (e.g. ["code"]). While the app
     *  is installed AND dock-visible, the named built-in section is superseded:
     *  the dock shows this app in its place and the section router sends the
     *  built-in's slot here. 🔴 REVERSIBLE BY CONSTRUCTION — uninstalling or
     *  hiding the .aip app restores the built-in immediately (see
     *  lib/appRegistry.ts resolveSupersedeState), because a user must never lose
     *  access to a working app because an install went wrong. Only ids in
     *  SUPERSEDABLE_MODULES are legal, and the replacement is disclosed at
     *  install ("This app replaces the built-in Code app"). */
    supersedes?: string[];

    /** Opt in to opening as the app's OWN floating, dock-free OS window instead
     *  of inside the main window's app area (see AppWindowDecl). ABSENT — or
     *  `{ "floating": false }` — keeps today's inline behaviour exactly. Not a
     *  capability: an app window is the same sandboxed iframe with the same
     *  declared capabilities, just in a window of its own. Cannot be combined
     *  with `supersedes` (a superseding app owns a section slot in the MAIN
     *  window). */
    window?: AppWindowDecl;

    /** Optional icon file name (relative to the app folder root). */
    icon?: string;

    // ── Built-in-only fields (ignored for external apps) ──────────────────────
    /** The OS control-panel app itself. */
    system?: boolean;
    /** Which dock side: 'left' (reorderable, hideable) or 'right' (pinned utility). */
    dockSide?: 'left' | 'right';
    /** SQLite content-file names this built-in app owns (for .aip data export/import). */
    dataFiles?: string[];
    /** Note about data deliberately NOT exported (e.g. credential exclusions). */
    exportNote?: string;
}

// ── Superseding a built-in app ───────────────────────────────────────────────
// A .aip app may REPLACE a built-in dock app (the .aip conversions of Code,
// Kanban, Connect, … must not leave the user with two "Code" pills). The
// manifest field is `supersedes`; lib/appRegistry.ts resolves it into the state
// the dock + section router read.

/** Built-in module ids a .aip app may supersede.
 *
 *  🔴 'apps' is deliberately NOT supersedable: the Apps manager is the ONLY
 *  surface that can uninstall or hide the superseding app, so an app that could
 *  replace it could strand the user with no way back. Everything else is fair
 *  game, including the pinned right-side utilities (connect, docs) — being
 *  un-hideable is exactly why they need a supersede path. */
export const SUPERSEDABLE_MODULES: AppSection[] = ['chat', 'kanban', 'code', 'models', 'connect', 'docs'];

/** Is this a built-in module id a .aip app is allowed to replace? */
export const isSupersedableModule = (module: string): module is AppSection =>
    (SUPERSEDABLE_MODULES as string[]).includes(module);

/** The built-ins this manifest claims to replace, unknown/illegal ids dropped.
 *  🔴 Never throws and never trusts the record: validateManifest rejects a bad
 *  id at install, but a record written by an older build (or hand-edited on
 *  disk) must degrade to "supersedes nothing", never to a broken dock. */
export const supersedeClaimsOf = (manifest: AppManifest): AppSection[] =>
    (Array.isArray(manifest.supersedes) ? manifest.supersedes : []).filter(isSupersedableModule);

/** Install-disclosure lines for a manifest's supersede claims. Pure (no
 *  imports) so capabilities.ts can call it from installDisclosureLines. The
 *  label is intentionally blunt: replacing a built-in is a bigger change to the
 *  user's OS than any single capability. */
export const supersedeDisclosureLines = (
    manifest: AppManifest,
    labelFor: (module: string) => string = (module) => module,
): Array<{ title: string; detail: string; risk: 'low' | 'medium' | 'high' }> =>
    supersedeClaimsOf(manifest).map((module) => ({
        title: `Replaces the built-in ${labelFor(module)} app`,
        detail: `While this app is installed and shown in the dock, it takes the place of the built-in ${labelFor(module)} app. Removing or hiding this app brings the built-in back.`,
        risk: 'high',
    }));

// ── Validation ───────────────────────────────────────────────────────────────

export interface ManifestValidationResult {
    valid: boolean;
    errors: string[];
}

/** Validate an AutoTrigger-shaped object (a background task's trigger), pushing
 *  readable errors under `path`. Kept in sync with AutoTrigger in auto/types.ts. */
const validateTriggerShape = (trigger: unknown, path: string, errors: string[]): void => {
    if (!trigger || typeof trigger !== 'object') {
        errors.push(`${path} is missing (must be a trigger object).`);
        return;
    }
    const t = trigger as { type?: unknown; minutes?: unknown; hour?: unknown; minute?: unknown; weekday?: unknown };
    const isInt = (v: unknown, lo: number, hi: number): boolean =>
        typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
    switch (t.type) {
        case 'manual':
            return;
        case 'interval':
            if (typeof t.minutes !== 'number' || !Number.isFinite(t.minutes) || t.minutes <= 0) {
                errors.push(`${path}.minutes must be a positive number (minutes between runs; floored to 5).`);
            }
            return;
        case 'daily':
            if (!isInt(t.hour, 0, 23)) errors.push(`${path}.hour must be an integer 0–23.`);
            if (!isInt(t.minute, 0, 59)) errors.push(`${path}.minute must be an integer 0–59.`);
            return;
        case 'weekly':
            if (!isInt(t.weekday, 0, 6)) errors.push(`${path}.weekday must be an integer 0–6 (0 = Sunday).`);
            if (!isInt(t.hour, 0, 23)) errors.push(`${path}.hour must be an integer 0–23.`);
            if (!isInt(t.minute, 0, 59)) errors.push(`${path}.minute must be an integer 0–59.`);
            return;
        default:
            errors.push(`${path}.type must be one of "manual", "interval", "daily", "weekly".`);
    }
};

/** Validate a parsed app.json object. Returns readable errors (empty = valid). */
export const validateManifest = (raw: unknown): ManifestValidationResult => {
    const errors: string[] = [];
    if (!raw || typeof raw !== 'object') {
        return { valid: false, errors: ['app.json is not a JSON object.'] };
    }
    const m = raw as Partial<AppManifest>;

    if (typeof m.id !== 'string' || !m.id.trim()) errors.push('Missing or empty "id".');
    if (typeof m.name !== 'string' || !m.name.trim()) errors.push('Missing or empty "name".');
    if (typeof m.version !== 'string' || !m.version.trim()) errors.push('Missing or empty "version".');
    if (typeof m.description !== 'string') errors.push('Missing "description" (must be a string).');
    if (m.entry !== undefined && (typeof m.entry !== 'string' || !m.entry.trim())) {
        errors.push('"entry" must be a non-empty string when present (defaults to "index.html").');
    }
    if (m.icon !== undefined && (typeof m.icon !== 'string' || !m.icon.trim())) {
        errors.push('"icon" must be a file name string when present (e.g. "icon.png").');
    }

    if (Array.isArray(m.capabilities)) {
        // The valid list is derived from the capability registry (the single
        // source of truth) — never hand-maintained here. See lib/capabilities.ts.
        for (const cap of m.capabilities) {
            if (!ALL_CAPABILITIES.includes(cap)) {
                errors.push(`Unknown capability "${String(cap)}". Valid: ${ALL_CAPABILITIES.join(', ')}.`);
            }
        }
    } else if (m.capabilities !== undefined) {
        errors.push('"capabilities" must be an array.');
    }

    if (m.webviewAllowlist !== undefined) {
        if (!Array.isArray(m.webviewAllowlist)) {
            errors.push('"webviewAllowlist" must be an array of domain strings.');
        } else {
            m.webviewAllowlist.forEach((entry, i) => {
                if (typeof entry !== 'string' || !entry.trim()) {
                    errors.push(`webviewAllowlist[${i}] must be a non-empty domain string.`);
                }
            });
        }
    }
    if (
        Array.isArray(m.capabilities) &&
        m.capabilities.includes('webview') &&
        (!Array.isArray(m.webviewAllowlist) || m.webviewAllowlist.length === 0)
    ) {
        errors.push('The "webview" capability requires a non-empty "webviewAllowlist" (the domains the app may open).');
    }

    if (m.httpAllowlist !== undefined) {
        if (!Array.isArray(m.httpAllowlist)) {
            errors.push('"httpAllowlist" must be an array of domain strings.');
        } else {
            m.httpAllowlist.forEach((entry, i) => {
                if (typeof entry !== 'string' || !entry.trim()) {
                    errors.push(`httpAllowlist[${i}] must be a non-empty domain string.`);
                }
            });
        }
    }
    if (
        Array.isArray(m.capabilities) &&
        m.capabilities.includes('hostHttp') &&
        (!Array.isArray(m.httpAllowlist) || m.httpAllowlist.length === 0)
    ) {
        errors.push('The "hostHttp" capability requires a non-empty "httpAllowlist" (the domains the app may request).');
    }

    if (m.shortcuts !== undefined) {
        if (!Array.isArray(m.shortcuts)) {
            errors.push('"shortcuts" must be an array of accelerator strings.');
        } else {
            m.shortcuts.forEach((entry, i) => {
                if (typeof entry !== 'string' || !entry.trim()) {
                    errors.push(`shortcuts[${i}] must be a non-empty accelerator string.`);
                }
            });
        }
    }
    if (
        Array.isArray(m.capabilities) &&
        m.capabilities.includes('globalShortcut') &&
        (!Array.isArray(m.shortcuts) || m.shortcuts.length === 0)
    ) {
        errors.push('The "globalShortcut" capability requires a non-empty "shortcuts" (the accelerators the app may register).');
    }

    if (m.openExternalAllowlist !== undefined) {
        if (!Array.isArray(m.openExternalAllowlist)) {
            errors.push('"openExternalAllowlist" must be an array of domain strings.');
        } else {
            m.openExternalAllowlist.forEach((entry, i) => {
                if (typeof entry !== 'string' || !entry.trim()) {
                    errors.push(`openExternalAllowlist[${i}] must be a non-empty domain string.`);
                }
            });
        }
    }
    // Note: "openExternal" does NOT require a non-empty allowlist — an app can declare
    // it for mailto: links alone (http/https just stays blocked without listed hosts).

    if (m.terminalCommandPrefixes !== undefined) {
        if (!Array.isArray(m.terminalCommandPrefixes)) {
            errors.push('"terminalCommandPrefixes" must be an array of command-prefix strings.');
        } else {
            m.terminalCommandPrefixes.forEach((entry, i) => {
                // A prefix is the command's FIRST TOKEN — no whitespace, no shell
                // metacharacters (a declared "rm -rf" would be a lie the runtime
                // never matches, and ";" would smuggle chaining into the disclosure).
                if (typeof entry !== 'string' || !entry.trim() || /\s/.test(entry) || /[;&|`$<>]/.test(entry)) {
                    errors.push(
                        `terminalCommandPrefixes[${i}] must be a single command token (no spaces or shell characters).`,
                    );
                }
            });
        }
    }
    // "terminal" does NOT require declared prefixes — an app that declares none
    // simply prompts per prefix at runtime (the existing per-command consent).

    if (m.backgroundTasks !== undefined) {
        if (!Array.isArray(m.backgroundTasks)) {
            errors.push('"backgroundTasks" must be an array.');
        } else {
            if (m.backgroundTasks.length > MAX_BACKGROUND_TASKS_PER_APP) {
                errors.push(
                    `"backgroundTasks" has ${m.backgroundTasks.length} entries; the maximum is ${MAX_BACKGROUND_TASKS_PER_APP}.`,
                );
            }
            const seenIds = new Set<string>();
            m.backgroundTasks.forEach((task, i) => {
                if (!task || typeof task !== 'object') {
                    errors.push(`backgroundTasks[${i}] is not an object.`);
                    return;
                }
                const t = task as Partial<BackgroundTaskDecl>;
                if (typeof t.id !== 'string' || !t.id.trim()) {
                    errors.push(`backgroundTasks[${i}].id is missing (must be a non-empty string).`);
                } else if (seenIds.has(t.id)) {
                    errors.push(`backgroundTasks[${i}].id "${t.id}" is duplicated (ids must be unique within an app).`);
                } else {
                    seenIds.add(t.id);
                }
                if (t.name !== undefined && typeof t.name !== 'string') {
                    errors.push(`backgroundTasks[${i}].name must be a string when present.`);
                }
                if (t.description !== undefined && typeof t.description !== 'string') {
                    errors.push(`backgroundTasks[${i}].description must be a string when present.`);
                }
                validateTriggerShape(t.trigger, `backgroundTasks[${i}].trigger`, errors);
            });
        }
    }
    // "background" ⟺ a non-empty "backgroundTasks": the capability is pointless
    // without tasks, and tasks can't run without the capability (mirrors webview/
    // hostHttp requiring their allowlist).
    if (
        Array.isArray(m.capabilities) &&
        m.capabilities.includes('background') &&
        (!Array.isArray(m.backgroundTasks) || m.backgroundTasks.length === 0)
    ) {
        errors.push('The "background" capability requires a non-empty "backgroundTasks" (the tasks the app may run).');
    }
    if (
        Array.isArray(m.backgroundTasks) &&
        m.backgroundTasks.length > 0 &&
        (!Array.isArray(m.capabilities) || !m.capabilities.includes('background'))
    ) {
        errors.push('"backgroundTasks" requires the "background" capability (declare it in "capabilities").');
    }

    if (m.dataStoreRequests !== undefined) {
        if (!Array.isArray(m.dataStoreRequests)) {
            errors.push('"dataStoreRequests" must be an array.');
        } else {
            m.dataStoreRequests.forEach((req, i) => {
                if (!req || typeof req !== 'object') return errors.push(`dataStoreRequests[${i}] is not an object.`);
                if (typeof req.key !== 'string' || !req.key.trim()) errors.push(`dataStoreRequests[${i}].key is missing.`);
                if (typeof req.what !== 'string' || !req.what.trim()) errors.push(`dataStoreRequests[${i}].what is missing.`);
                if (typeof req.why !== 'string' || !req.why.trim()) errors.push(`dataStoreRequests[${i}].why is missing.`);
            });
        }
    }

    if (m.toolsStoreRequests !== undefined) {
        if (!Array.isArray(m.toolsStoreRequests)) {
            errors.push('"toolsStoreRequests" must be an array.');
        } else {
            m.toolsStoreRequests.forEach((req, i) => {
                if (!req || typeof req !== 'object') return errors.push(`toolsStoreRequests[${i}] is not an object.`);
                if (typeof req.toolName !== 'string' || !req.toolName.trim())
                    errors.push(`toolsStoreRequests[${i}].toolName is missing.`);
                if (typeof req.description !== 'string' || !req.description.trim())
                    errors.push(`toolsStoreRequests[${i}].description is missing.`);
                if (typeof req.why !== 'string' || !req.why.trim()) errors.push(`toolsStoreRequests[${i}].why is missing.`);
            });
        }
    }

    if (m.apiExports !== undefined) {
        if (!Array.isArray(m.apiExports)) {
            errors.push('"apiExports" must be an array.');
        } else {
            const seenNames = new Set<string>();
            m.apiExports.forEach((exp, i) => {
                if (!exp || typeof exp !== 'object') return errors.push(`apiExports[${i}] is not an object.`);
                if (typeof exp.name !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(exp.name)) {
                    errors.push(
                        `apiExports[${i}].name must be a valid function name (letters, digits, underscores; not starting with a digit).`,
                    );
                } else if (seenNames.has(exp.name)) {
                    errors.push(`apiExports[${i}].name "${exp.name}" is duplicated (names must be unique).`);
                } else {
                    seenNames.add(exp.name);
                }
                if (typeof exp.description !== 'string' || !exp.description.trim())
                    errors.push(`apiExports[${i}].description is missing.`);
                if (typeof exp.why !== 'string' || !exp.why.trim()) errors.push(`apiExports[${i}].why is missing.`);
            });
        }
    }

    if (m.apiRequests !== undefined) {
        if (!Array.isArray(m.apiRequests)) {
            errors.push('"apiRequests" must be an array.');
        } else {
            m.apiRequests.forEach((req, i) => {
                if (!req || typeof req !== 'object') return errors.push(`apiRequests[${i}] is not an object.`);
                const wildcard = req.appId === API_WILDCARD;
                if (typeof req.appId !== 'string' || !req.appId.trim())
                    errors.push(`apiRequests[${i}].appId is missing.`);
                if (req.methods !== undefined && !Array.isArray(req.methods))
                    errors.push(`apiRequests[${i}].methods must be an array of method names.`);
                // `why` is required for every request; for the wildcard it is the
                // ONLY justification the user ever sees, so say so in the error.
                if (typeof req.why !== 'string' || !req.why.trim()) {
                    errors.push(
                        wildcard
                            ? `apiRequests[${i}].why is required for the "*" (any app) request — it is the only explanation the user sees for the broadest grant in the system.`
                            : `apiRequests[${i}].why is missing.`,
                    );
                }
                // A version pin on "*" would apply to every app on the machine —
                // meaningless, and a trap (most targets would silently refuse).
                if (wildcard && req.minVersion !== undefined) {
                    errors.push(
                        `apiRequests[${i}].minVersion cannot be used with the "*" (any app) request — a pin only makes sense against one named app.`,
                    );
                } else if (req.minVersion !== undefined) {
                    if (typeof req.minVersion !== 'string' || !VERSION_PIN_RE.test(req.minVersion.trim())) {
                        errors.push(
                            `apiRequests[${i}].minVersion must be a dotted version string (e.g. "1.2" or "2.0.1").`,
                        );
                    }
                }
            });
        }
    }

    if (m.supersedes !== undefined) {
        if (!Array.isArray(m.supersedes)) {
            errors.push('"supersedes" must be an array of built-in app ids (e.g. ["code"]).');
        } else {
            const seenModules = new Set<string>();
            m.supersedes.forEach((module, i) => {
                if (typeof module !== 'string' || !module.trim()) {
                    errors.push(`supersedes[${i}] must be a non-empty built-in app id.`);
                    return;
                }
                if (!isSupersedableModule(module)) {
                    errors.push(
                        `supersedes[${i}] "${module}" is not a built-in app that can be replaced. Valid: ${SUPERSEDABLE_MODULES.join(', ')}.`,
                    );
                    return;
                }
                if (seenModules.has(module)) {
                    errors.push(`supersedes[${i}] "${module}" is duplicated.`);
                    return;
                }
                seenModules.add(module);
            });
        }
    }

    // The `window` block. ABSENT is the normal case and must stay silent — the
    // app opens inline exactly as it does today. A block that IS present is
    // checked strictly, because a bad one produces a real OS window the user has
    // to deal with (a 12×12 always-on-top sliver with no close button is worse
    // than a refused install). Unknown keys inside the block are deliberately
    // TOLERATED, matching the rest of this manifest: an older ChatOSS must not
    // refuse to install an app that declares a field a newer build understands.
    if (m.window !== undefined) {
        if (!m.window || typeof m.window !== 'object' || Array.isArray(m.window)) {
            errors.push('"window" must be an object (e.g. { "floating": true, "width": 720, "height": 460 }).');
        } else {
            const w = m.window as Partial<AppWindowDecl>;
            if (typeof w.floating !== 'boolean') {
                errors.push(
                    '"window".floating is required and must be a boolean (true = open in its own floating window, false = inline in the main window).',
                );
            }
            const dim = (value: unknown, field: string): void => {
                if (value === undefined) return;
                if (
                    typeof value !== 'number' ||
                    !Number.isFinite(value) ||
                    value < APP_WINDOW_MIN_DIM ||
                    value > APP_WINDOW_MAX_DIM
                ) {
                    errors.push(
                        `"window".${field} must be a number between ${APP_WINDOW_MIN_DIM} and ${APP_WINDOW_MAX_DIM} (logical pixels).`,
                    );
                }
            };
            dim(w.width, 'width');
            dim(w.height, 'height');
            dim(w.minWidth, 'minWidth');
            dim(w.minHeight, 'minHeight');
            // A min bigger than the initial size is a contradiction: the window
            // would open larger than the manifest asked for.
            if (typeof w.minWidth === 'number' && typeof w.width === 'number' && w.minWidth > w.width) {
                errors.push(`"window".minWidth (${w.minWidth}) cannot be larger than "window".width (${w.width}).`);
            }
            if (typeof w.minHeight === 'number' && typeof w.height === 'number' && w.minHeight > w.height) {
                errors.push(
                    `"window".minHeight (${w.minHeight}) cannot be larger than "window".height (${w.height}).`,
                );
            }
            for (const field of ['alwaysOnTop', 'decorations', 'resizable', 'skipTaskbar'] as const) {
                if (w[field] !== undefined && typeof w[field] !== 'boolean') {
                    errors.push(`"window".${field} must be a boolean when present.`);
                }
            }
            if (
                w.title !== undefined &&
                (typeof w.title !== 'string' || !w.title.trim() || w.title.length > APP_WINDOW_MAX_TITLE)
            ) {
                errors.push(
                    `"window".title must be a non-empty string of at most ${APP_WINDOW_MAX_TITLE} characters when present (defaults to the app's name).`,
                );
            }
            // A superseding app takes over a built-in's slot INSIDE the main
            // window; it cannot simultaneously be its own floating window. Catch
            // the contradiction at install rather than silently ignoring one half.
            if (w.floating === true && Array.isArray(m.supersedes) && m.supersedes.length > 0) {
                errors.push(
                    '"window".floating cannot be combined with "supersedes" — an app that replaces a built-in app renders in the main window\'s section slot.',
                );
            }
        }
    }

    if (m.scopedDataKeys !== undefined && !Array.isArray(m.scopedDataKeys)) {
        errors.push('"scopedDataKeys" must be an array.');
    }
    if (m.scopedTools !== undefined && !Array.isArray(m.scopedTools)) {
        errors.push('"scopedTools" must be an array.');
    }

    return { valid: errors.length === 0, errors };
};

/** Fill optional manifest fields with their defaults ("entry" → index.html,
 *  arrays → empty). Run after validateManifest, before using a manifest. */
export const normalizeManifest = (m: AppManifest): AppManifest => ({
    ...m,
    entry: typeof m.entry === 'string' && m.entry.trim() ? m.entry : 'index.html',
    capabilities: Array.isArray(m.capabilities) ? m.capabilities : [],
    webviewAllowlist: Array.isArray(m.webviewAllowlist) ? m.webviewAllowlist : [],
    httpAllowlist: Array.isArray(m.httpAllowlist) ? m.httpAllowlist : [],
    shortcuts: Array.isArray(m.shortcuts) ? m.shortcuts : [],
    openExternalAllowlist: Array.isArray(m.openExternalAllowlist) ? m.openExternalAllowlist : [],
    backgroundTasks: Array.isArray(m.backgroundTasks) ? m.backgroundTasks : [],
    // Unknown/illegal ids are dropped here too (not just at resolution time), so
    // a stored record can never carry a claim the OS would have to re-validate.
    supersedes: Array.isArray(m.supersedes) ? m.supersedes.filter(isSupersedableModule) : [],
    dataStoreRequests: Array.isArray(m.dataStoreRequests) ? m.dataStoreRequests : [],
    toolsStoreRequests: Array.isArray(m.toolsStoreRequests) ? m.toolsStoreRequests : [],
    scopedDataKeys: Array.isArray(m.scopedDataKeys) ? m.scopedDataKeys : [],
    scopedTools: Array.isArray(m.scopedTools) ? m.scopedTools : [],
});

/** Type guard: is this manifest a built-in (pre-approved) app? */
export const isBuiltInManifest = (manifest: AppManifest): boolean => manifest.builtIn === true;

/** Does this manifest request a given capability? */
export const hasCapability = (manifest: AppManifest, capability: AppCapability): boolean =>
    Array.isArray(manifest.capabilities) && manifest.capabilities.includes(capability);