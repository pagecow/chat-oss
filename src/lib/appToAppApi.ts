// appToAppApi — the app-to-app API runtime (the headless service model).
//
// Every .aip app can EXPORT functions (manifest apiExports) and CALL other
// apps' APIs (manifest apiRequests), both approved at install/update with ZERO
// runtime prompts. This module is the host-side router:
//
//   • registerApiSession(session) — appRuntime.launchApp registers every
//     session here (keyed by app id; a visible session is preferred for calls).
//   • registerApiHandler(sessionId, name, handler) — the bridge's
//     apps.registerApi registers the app's exported implementations.
//   • callAppApi(appId, method, args) — routes a call to the target app's
//     OPEN frame, or BOOTS IT HEADLESS (offscreen sandboxed iframe, the same
//     runtime as a background task) when it's closed, waits for the handler,
//     dispatches, and returns the result.
//
// BUILT-IN SERVICES: besides installed .aip apps, the OS ships built-in
// services (lib/appRegistry.ts BUILT_IN_SERVICES — the Agent Engine
// com.chatoss.engine is the first). They are always available and boot
// headless from their BUNDLED folder (forceInline — the aip:// protocol only
// serves installed apps). A built-in service's headless session is seeded with
// the CALLING app's picked roots, so the service's default tool executor can
// work in the folders the caller's user already consented to.
//
// Lifecycle (host-owned): headless-booted sessions idle-timeout after 5
// minutes of NO IN-FLIGHT CALLS and dispose; a frame error disposes the session
// and the next call re-boots; one headless session per app; each call times out
// at 30s by default (callers may pass a longer timeoutMs for long-running
// methods like the engine's runTurn).
//
// 🔴 IDLE ≠ "five minutes since the last call STARTED". The idle countdown is
// DISARMED the moment a call enters a session and re-armed only when the LAST
// in-flight call on it settles. Before that guard, an Orchestrate turn longer
// than five minutes — or a human taking four minutes to answer an ask_question,
// which is a second concurrent call (`answer`) landing on the same session mid-
// runTurn — got the engine's frame pulled out from under it. See FIX 1 in
// docs/app-to-app-api-design.md.
//
// See docs/app-to-app-api-design.md.

import { launchApp, type AppRuntimeSession } from './appRuntime';
import { appFolderFor, getExternalApp } from './externalApps';
import { APP_DESCRIPTORS, builtInServiceFor, manifestForDescriptor, BUILT_IN_SERVICES } from './appRegistry';
import { hostApiHandlerFor } from './hostApiHandlers';
import {
    apiRequestAllows,
    apiRequestFor,
    satisfiesMinVersion,
    type AppManifest,
} from './appManifest';

const IDLE_TIMEOUT_MS = 5 * 60_000;
const CALL_TIMEOUT_MS = 30_000;
const HANDLER_WAIT_MS = 10_000;

/** Options a caller can pass through apps.call's 4th argument. */
export interface CallAppApiOptions {
    /** Per-call timeout (default 30s). Long-running methods (the engine's
     *  runTurn) pass a longer budget — the caller gets an error, never a hang. */
    timeoutMs?: number;
    /** The CALLING app's picked roots, seeded into a built-in service's
     *  headless session so its default executor can work in folders the
     *  caller's user already consented to. */
    seedRoots?: string[];
    /** The CALLING app's id. When present, the host resolves the caller's
     *  manifest and enforces its `apiRequests` declaration itself — the target
     *  app + method (apiRequestAllows, so a `"*"` wildcard is honoured in ONE
     *  place) and, 🔴 the part nothing enforced before, the entry's `minVersion`
     *  pin against the target's actual manifest version. The bridge's own check
     *  is the fast path; this is the authority. Absent = a host-internal call
     *  (an agent invoking an exported API as a global tool), which carries no
     *  caller declaration to enforce. */
    callerAppId?: string;
}

interface ApiSessionState {
    session: AppRuntimeSession;
    /** True for a host-booted offscreen session (vs. the app's own window). */
    headless: boolean;
    lastUsedAt: number;
    idleTimer: ReturnType<typeof setTimeout> | null;
    /** The app's registered API handlers, by exported name. */
    handlers: Map<string, (args: unknown) => unknown | Promise<unknown>>;
    /** In-flight calls awaiting the frame's apiResult reply. */
    pendingCalls: Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
    /** 🔴 Calls currently INSIDE callAppApi for this session — counted from
     *  before the handler wait to the finally, so it covers the windows
     *  pendingCalls does not (booting, waiting for a handler to register). The
     *  idle timer must never fire while this is > 0. */
    inFlight: number;
    callCounter: number;
}

const apiSessions = new Map<string, ApiSessionState[]>();

const stateFor = (session: AppRuntimeSession, headless: boolean): ApiSessionState => ({
    session,
    headless,
    lastUsedAt: Date.now(),
    idleTimer: null,
    handlers: new Map(),
    pendingCalls: new Map(),
    inFlight: 0,
    callCounter: 0,
});

/** appRuntime.launchApp registers every session here. */
export const registerApiSession = (session: AppRuntimeSession): void => {
    const list = apiSessions.get(session.manifest.id) ?? [];
    list.push(stateFor(session, false));
    apiSessions.set(session.manifest.id, list);
};

/** appRuntime's session close removes the session here. */
export const unregisterApiSession = (sessionId: string): void => {
    for (const [appId, list] of apiSessions) {
        const next = list.filter((state) => state.session.id !== sessionId);
        if (next.length === 0) apiSessions.delete(appId);
        else apiSessions.set(appId, next);
    }
};

/** The bridge's apps.registerApi registers a handler for its session. */
export const registerApiHandler = (
    sessionId: string,
    name: string,
    handler: (args: unknown) => unknown | Promise<unknown>,
): void => {
    for (const list of apiSessions.values()) {
        const state = list.find((entry) => entry.session.id === sessionId);
        if (state) {
            state.handlers.set(name, handler);
            return;
        }
    }
};

/** appRuntime's messageHandler routes the frame's apiResult replies here. */
export const resolveApiCall = (
    sessionId: string,
    callId: string,
    result: unknown,
    error?: string,
): void => {
    for (const list of apiSessions.values()) {
        const state = list.find((entry) => entry.session.id === sessionId);
        if (state) {
            const pending = state.pendingCalls.get(callId);
            if (pending) {
                state.pendingCalls.delete(callId);
                if (error) pending.reject(new Error(error));
                else pending.resolve(result);
            }
            return;
        }
    }
};

/** Pick the best session for a call: a visible (non-headless) one first, then
 *  any open one, then a headless boot. */
const pickSession = (appId: string): ApiSessionState | null => {
    const list = apiSessions.get(appId) ?? [];
    const visible = list.find((state) => !state.headless);
    if (visible) return visible;
    return list[0] ?? null;
};

/** Boot the target app headless (offscreen, same runtime as a background
 *  task) and wait for it to register its API handlers. Built-in services boot
 *  from their bundled folder (forceInline); installed .aip apps boot from
 *  their stored record. */
const bootHeadless = async (appId: string, opts?: CallAppApiOptions): Promise<ApiSessionState> => {
    const builtIn = builtInServiceFor(appId);
    let session: AppRuntimeSession;
    if (builtIn) {
        session = launchApp(document.body, await builtIn.folder(), {
            headless: true,
            forceInline: true,
            seedRoots: opts?.seedRoots,
        });
    } else {
        const record = getExternalApp(appId);
        if (!record) throw new Error(`No installed app with id "${appId}".`);
        session = launchApp(document.body, appFolderFor(record), { headless: true });
    }
    const state = stateFor(session, true);
    const list = apiSessions.get(appId) ?? [];
    list.push(state);
    apiSessions.set(appId, list);

    // Wait for the app to register at least one handler (it registers on load).
    const deadline = Date.now() + HANDLER_WAIT_MS;
    while (state.handlers.size === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return state;
};

/** True while any call is inside this session — dispatched (pendingCalls) or
 *  still booting / waiting for its handler (inFlight). */
const isBusy = (state: ApiSessionState): boolean => state.inFlight > 0 || state.pendingCalls.size > 0;

/** Stop the idle countdown (a call just entered the session). */
const disarmIdleTimer = (state: ApiSessionState): void => {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = null;
};

/** Arm the idle timer for a headless session (dispose after 5 min unused).
 *
 *  🔴 A BUSY session is never armed. Two ways this used to kill a live run:
 *  a long runTurn started while a timer armed by an EARLIER call was still
 *  counting down (nothing disarmed it), and a short concurrent call (the
 *  `answer` that settles a human-in-the-loop ask) armed a fresh timer while the
 *  runTurn it belongs to was still in flight. So: disarm on entry, arm only
 *  when the LAST call settles, and re-check at fire time. */
/** Tear a session down and forget it, so the NEXT call boots a fresh frame.
 *  🔴 Used both by the idle timer and by the handler-wait recovery below: until
 *  this existed, the ONLY thing that ever unregistered a session was the idle
 *  timer, so a frame that died — or that never registered its handlers — stayed
 *  in the registry forever and poisoned every later call to that app with
 *  "did not register its <method> handler". That is what made the Agent Engine
 *  fail intermittently: one bad boot and the app was broken until something
 *  else happened to evict the session. */
const dropSession = (state: ApiSessionState): void => {
    disarmIdleTimer(state);
    for (const pending of state.pendingCalls.values()) {
        pending.reject(new Error('The app was restarted while this call was in flight.'));
    }
    state.pendingCalls.clear();
    try {
        state.session.close();
    } catch {
        // already gone — unregistering below is what matters
    }
    unregisterApiSession(state.session.id);
};

const armIdleTimer = (state: ApiSessionState): void => {
    if (!state.headless) return;
    disarmIdleTimer(state);
    if (isBusy(state)) return;
    state.idleTimer = setTimeout(() => {
        state.idleTimer = null;
        // Belt and braces: a call may have entered between the arm and the fire
        // without going through disarmIdleTimer (a future caller path).
        if (isBusy(state)) return;
        // Dispose the headless session — the next call re-boots it.
        dropSession(state);
    }, IDLE_TIMEOUT_MS);
};

/**
 * Call another app's exported API. The caller's manifest apiRequests must name
 * the target (enforced by the bridge BEFORE this is called); here the target's
 * apiExports bounds the method. Boots the target headless when it's closed —
 * installed .aip apps from their stored record, built-in services (the Agent
 * Engine) from their bundled folder.
 */
export const callAppApi = async (
    appId: string,
    method: string,
    args: unknown,
    opts?: CallAppApiOptions,
): Promise<unknown> => {
    const timeoutMs = opts?.timeoutMs ?? CALL_TIMEOUT_MS;

    // The target's exported methods bound the call. Built-in services declare
    // them in their bundled manifest; installed apps in their stored record.
    const builtIn = builtInServiceFor(appId);
    if (builtIn) {
        // First contact with a built-in service: publish its exported APIs as
        // global tools (fire-and-forget — the call must not wait on it).
        void ensureBuiltInServiceTools(appId);
    }
    const targetManifest = builtIn ? await builtIn.manifest() : getExternalApp(appId)?.manifest;
    if (!targetManifest) {
        throw new Error(`No installed app with id "${appId}".`);
    }
    const exported = targetManifest.apiExports ?? [];
    if (!exported.some((exp) => exp.name === method)) {
        throw new Error(`The app "${appId}" does not export a method named "${method}".`);
    }

    // The CALLER's declaration, enforced host-side (the bridge's check is the
    // fast path). This is where `minVersion` finally means something.
    if (opts?.callerAppId) {
        await enforceCallerDeclaration(opts.callerAppId, appId, method, targetManifest.version);
    }

    // 🔴 HOST-SERVED METHODS — dispatch here, with NO frame at all.
    //
    // This is the seam that lets `com.chatoss.engine` be the real Code/Create
    // engine instead of the plain-JS reimplementation in
    // `lib/engineService/engine.js`: App.tsx registers the engine's methods via
    // `registerHostApi`, and this returns without ever calling `bootHeadless`.
    //
    // 🔴 PLACED DELIBERATELY AFTER the two gates above, never before them. The
    // manifest check ("does this service export `method`?") and
    // `enforceCallerDeclaration` (the caller's `apiRequests` + `minVersion`)
    // have already run, so a host handler cannot widen a service's public
    // surface or skip a permission — it only changes WHO EXECUTES a call that
    // was already declared and already authorized. Moving this above them would
    // turn the registry into a permission bypass.
    const hostHandler = hostApiHandlerFor(appId, method);
    if (hostHandler) {
        return await hostHandler(args, { callerAppId: opts?.callerAppId, timeoutMs });
    }

    let state = pickSession(appId);
    let freshlyBooted = false;
    if (!state) {
        state = await bootHeadless(appId, opts);
        freshlyBooted = true;
    }
    state.lastUsedAt = Date.now();
    // 🔴 The session is BUSY from here to the finally: stop any countdown armed
    // by an earlier call and keep the next arm from happening until this call
    // settles (FIX 1 — see armIdleTimer).
    state.inFlight += 1;
    disarmIdleTimer(state);

    let callId: string | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    try {
        // Wait for the specific handler (the app may still be loading).
        const waitForHandler = async (target: ApiSessionState): Promise<boolean> => {
            const deadline = Date.now() + HANDLER_WAIT_MS;
            while (!target.handlers.has(method) && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
            return target.handlers.has(method);
        };

        if (!(await waitForHandler(state))) {
            // 🔴 SELF-HEAL. A session we did not just boot and that never came up
            // is a DEAD frame, not a slow one — reusing it fails forever, which is
            // exactly how the Agent Engine ended up "working sometimes". Drop it
            // and boot once more; only a fresh frame that still fails is a real
            // error worth reporting.
            if (!freshlyBooted) {
                state.inFlight -= 1;
                dropSession(state);
                state = await bootHeadless(appId, opts);
                freshlyBooted = true;
                state.lastUsedAt = Date.now();
                state.inFlight += 1;
                disarmIdleTimer(state);
            }
            if (!state.handlers.has(method) && !(await waitForHandler(state))) {
                throw new Error(
                    `The app "${appId}" did not register its "${method}" handler.` +
                        (state.handlers.size > 0
                            ? ` It registered: ${[...state.handlers.keys()].join(', ')}.`
                            : ' It registered nothing at all — its entry script probably threw.'),
                );
            }
        }

        // `state` can be REASSIGNED above (the self-heal re-boot), so pin the
        // session we are actually dispatching to — the closures below must not
        // capture a variable that could point at the dropped session.
        const live = state;
        live.callCounter += 1;
        callId = `api-${live.callCounter}`;
        const pendingId = callId;
        const result = new Promise<unknown>((resolve, reject) => {
            live.pendingCalls.set(pendingId, { resolve, reject });
            live.session.iframe.contentWindow?.postMessage(
                { __chatoss: 'v1', apiCall: { callId: pendingId, method, args } },
                '*',
            );
        });

        // Call timeout: the caller gets an error, never a hang. The timer is
        // cleared in the finally — a 30-minute runTurn budget left dangling
        // would keep a timer (and its rejection) alive long after the call.
        const timeout = new Promise<never>((_, reject) => {
            timeoutTimer = setTimeout(
                () => reject(new Error(`The call to ${appId}.${method} timed out after ${timeoutMs}ms.`)),
                timeoutMs,
            );
        });

        return await Promise.race([result, timeout]);
    } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (callId) state.pendingCalls.delete(callId);
        state.inFlight -= 1;
        // Arm the idle timer when the call COMPLETES, not when it starts — and
        // only when it was the LAST call in flight (armIdleTimer re-checks).
        armIdleTimer(state);
    }
};

// ── Caller-declaration enforcement (apiRequests, including minVersion) ────────

/** Resolve any app id to its manifest: a built-in service, an installed .aip
 *  app, or a built-in dock app (com.chatoss.<module>). Undefined = unknown id. */
const manifestForAppId = async (appId: string): Promise<AppManifest | undefined> => {
    const service = builtInServiceFor(appId);
    if (service) return service.manifest();
    const record = getExternalApp(appId);
    if (record) return record.manifest;
    const descriptor = APP_DESCRIPTORS.find((entry) => `com.chatoss.${entry.module}` === appId);
    return descriptor ? manifestForDescriptor(descriptor) : undefined;
};

/** Enforce the calling app's own `apiRequests` declaration against this call.
 *
 *  🔴 `minVersion` was documented as enforced in five places (its own type
 *  comment included) and had ZERO enforcement code — a caller could pin
 *  "com.chatoss.kanban" ">= 2.0" and silently be served v1.0's API. It is
 *  enforced HERE, the one layer that knows the target's actual manifest
 *  version, and the error names BOTH versions so the app author can act on it. */
const enforceCallerDeclaration = async (
    callerAppId: string,
    targetAppId: string,
    method: string,
    targetVersion: string,
): Promise<void> => {
    const callerManifest = await manifestForAppId(callerAppId);
    // An unknown caller id can't be checked against a declaration it doesn't
    // have; the bridge already refused undeclared calls before we got here.
    if (!callerManifest) return;
    if (!apiRequestAllows(callerManifest, targetAppId, method)) {
        throw new Error(
            `"${callerAppId}" has not declared "apiRequests" for "${targetAppId}"."${method}" — declare it in app.json first.`,
        );
    }
    const pin = apiRequestFor(callerManifest, targetAppId)?.minVersion;
    if (!satisfiesMinVersion(targetVersion, pin)) {
        throw new Error(
            `"${callerAppId}" requires "${targetAppId}" v${pin} or newer, but the installed version is v${targetVersion}. Update "${targetAppId}".`,
        );
    }
};

/** Register an app's exported APIs as GLOBAL TOOLS callable by any agent —
 *  headless too (the executor routes through callAppApi, which boots the app
 *  when it's closed). Called at install/update. */
export const registerApiTools = async (appId: string): Promise<void> => {
    const record = getExternalApp(appId);
    if (!record) return;
    const { registerTool, registerToolExecutor } = await import('./globalToolsStore');
    for (const exp of record.manifest.apiExports ?? []) {
        const toolName = `${appId}.${exp.name}`;
        await registerTool(
            {
                type: 'function',
                function: {
                    name: toolName,
                    description: `${exp.description} (served by the app "${record.manifest.name}")`,
                    parameters: {
                        type: 'object',
                        properties: (exp.params as { properties?: Record<string, unknown> } | undefined)?.properties ?? {},
                    },
                },
            },
            appId,
        );
        registerToolExecutor(appId, toolName, (argsJson) =>
            callAppApi(appId, exp.name, argsJson ? JSON.parse(argsJson) : {}).then((value) =>
                typeof value === 'string' ? value : JSON.stringify(value),
            ),
        );
    }
};

/** Remove an app's exported-API tools (uninstall). */
export const unregisterApiTools = async (appId: string): Promise<void> => {
    const { unregisterTool } = await import('./globalToolsStore');
    unregisterTool(appId);
};

// ── Built-in service tools ────────────────────────────────────────────────────
// A built-in service's exported APIs also become global tools
// (<appId>.<method>) callable by any agent, headless too — the same contract
// as installed apps, but the service is always available (no install). The
// engine's runTurn is long-running, so its tool executor gets a long timeout.

/** Long-running methods get a generous call budget (the engine's runTurn). */
const LONG_RUNNING_METHODS = new Set(['runTurn']);
const LONG_RUN_TIMEOUT_MS = 30 * 60_000;

const builtInToolsRegistered = new Set<string>();

/** Register a built-in service's exported APIs as global tools (once). Called
 *  lazily on the first callAppApi to the service. */
export const ensureBuiltInServiceTools = async (appId: string): Promise<void> => {
    const service = builtInServiceFor(appId);
    if (!service || builtInToolsRegistered.has(appId)) return;
    builtInToolsRegistered.add(appId);
    const manifest = await service.manifest();
    const { registerTool, registerToolExecutor } = await import('./globalToolsStore');
    for (const exp of manifest.apiExports ?? []) {
        const toolName = `${appId}.${exp.name}`;
        await registerTool(
            {
                type: 'function',
                function: {
                    name: toolName,
                    description: `${exp.description} (served by the built-in service "${service.name}")`,
                    parameters: {
                        type: 'object',
                        properties: (exp.params as { properties?: Record<string, unknown> } | undefined)?.properties ?? {},
                    },
                },
            },
            appId,
        );
        const timeoutMs = LONG_RUNNING_METHODS.has(exp.name) ? LONG_RUN_TIMEOUT_MS : CALL_TIMEOUT_MS;
        registerToolExecutor(appId, toolName, (argsJson) =>
            callAppApi(appId, exp.name, argsJson ? JSON.parse(argsJson) : {}, { timeoutMs }).then((value) =>
                typeof value === 'string' ? value : JSON.stringify(value),
            ),
        );
    }
};

// ── API discovery ─────────────────────────────────────────────────────────────
// The OS vision is that any app can expose APIs, data and tools that any other
// app or agent can FIND and use. listAppApis is the registry side of that: one
// call returns every app-to-app API surface the OS currently has — installed
// .aip apps AND built-in services — read from the manifests, with whether each
// app has a live session right now. The bridge surfaces it to apps; the API
// Explorer app renders it.

/** One exported method in a discovery listing. */
export interface AppApiExportListing {
    name: string;
    description?: string;
    /** The declared JSON-schema-ish params shape (documentation for callers). */
    params?: Record<string, unknown>;
    why?: string;
    /** True when this export is ALSO callable by any agent as the global tool
     *  `<appId>.<name>`. Installed apps register their tools at install; a
     *  built-in service registers them on first contact, so this flips to true
     *  once anything has called the service in this session. */
    tools?: boolean;
}

/** One apiRequests declaration in a discovery listing (appId may be `"*"`). */
export interface AppApiRequestListing {
    appId: string;
    /** Empty = any method the target exports. */
    methods: string[];
    why: string;
}

/** One app's app-to-app API surface. */
export interface AppApiListing {
    appId: string;
    name: string;
    /** The manifest version — which IS the API version (minVersion pins compare
     *  against this). */
    version: string;
    /** Data-URL icon, when the app ships one (built-in services have none). */
    icon?: string;
    /** True for every entry today: installed .aip apps are listed because they
     *  are installed, and built-in services ship with the OS (always
     *  available). It stays in the shape so a future "known but not installed"
     *  source (an app store listing) can be folded in without a breaking change. */
    installed: boolean;
    /** true = a built-in service (com.chatoss.engine); false = an installed .aip app. */
    builtIn: boolean;
    /** Does this app have a LIVE session right now (its own window, or a
     *  host-booted headless one)? A closed app still answers calls — the host
     *  boots it — so this is a status light, not a precondition. */
    running: boolean;
    exports: AppApiExportListing[];
    requests: AppApiRequestListing[];
}

/** Is any session (visible or headless) currently live for this app id? */
const hasLiveSession = (appId: string): boolean => (apiSessions.get(appId)?.length ?? 0) > 0;

const listingFor = (
    manifest: AppManifest,
    opts: { builtIn: boolean; icon?: string; toolsRegistered: boolean },
): AppApiListing => ({
    appId: manifest.id,
    name: manifest.name,
    version: manifest.version,
    icon: opts.icon,
    installed: true,
    builtIn: opts.builtIn,
    running: hasLiveSession(manifest.id),
    exports: (manifest.apiExports ?? []).map((exp) => ({
        name: exp.name,
        description: exp.description,
        params: exp.params,
        why: exp.why,
        tools: opts.toolsRegistered,
    })),
    requests: (manifest.apiRequests ?? []).map((req) => ({
        appId: req.appId,
        methods: req.methods ?? [],
        why: req.why,
    })),
});

/**
 * Every app-to-app API surface the OS currently has: built-in services first
 * (they are always available), then installed .aip apps in install order.
 *
 * Async only because a built-in service's manifest is parsed from its BUNDLED
 * app.json on first use (Vite ?raw import) — there is no synchronous way to
 * read the engine's exports. A service whose manifest fails to load is skipped
 * rather than failing the whole listing: discovery must never be all-or-nothing.
 */
export const listAppApis = async (): Promise<AppApiListing[]> => {
    const listings: AppApiListing[] = [];
    for (const service of BUILT_IN_SERVICES) {
        try {
            const manifest = await service.manifest();
            listings.push(
                listingFor(manifest, {
                    builtIn: true,
                    toolsRegistered: builtInToolsRegistered.has(service.id),
                }),
            );
        } catch (err) {
            console.error(`[chatoss] built-in service "${service.id}" has an unreadable manifest:`, err);
        }
    }
    const { externalApps } = await import('./externalApps');
    for (const record of externalApps()) {
        listings.push(
            listingFor(record.manifest, {
                builtIn: false,
                icon: record.iconDataUrl,
                // An installed app's exports are registered as global tools at
                // install time (installExternalApp → registerApiTools).
                toolsRegistered: (record.manifest.apiExports ?? []).length > 0,
            }),
        );
    }
    return listings;
};
