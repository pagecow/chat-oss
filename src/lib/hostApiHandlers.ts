// 🔴 HOST-IMPLEMENTED app-to-app APIs — how a built-in service stops being an
// iframe.
//
// WHY THIS EXISTS. `com.chatoss.engine` (the platform agent engine that `.aip`
// apps call) shipped as a sandboxed offscreen iframe running
// `lib/engineService/engine.js` — a plain-JS REIMPLEMENTATION of the real Code
// engine. Being a raw script string injected into a frame, it can never import
// from `src/`, so it is a hard fork by construction, and it drifted: 59 tools
// against the real engine's 79, with no Launch mode, no PTY, no sub-agent
// management. The owner's goal is the opposite arrangement — "make the full
// Code/Create engine BE the unified ChatOSS engine used across all chat apps
// including .aip apps... leave behind the .aip one."
//
// 🔴 THE KEY INSIGHT: the iframe constrained the IMPLEMENTATION, never the API.
// A built-in service is dispatched by `appToAppApi.ts`, which already
// distinguishes built-in services from installed `.aip` apps — and nothing
// requires a built-in service to be a frame. So a service can be served by a
// HOST function instead, and `.aip` callers keep their exact contract
// (`apps.call('com.chatoss.engine', 'runTurn', …)`, the `engine.progress`
// event stream, `apiRequests` declarations, `minVersion`) while transparently
// getting the real engine.
//
// This module is only the REGISTRY. It is deliberately tiny and free of both
// React and the engine, so:
//   • `appToAppApi.ts` can consult it without importing the engine (which would
//     drag React and the Tauri bridge into the app-to-app runtime), and
//   • it is unit-testable in a bare `npx tsx` process.
//
// The same module-singleton + `register*` shape as `sleepBlocker.ts`,
// `runStatusSync.ts` and `registerTaskStartHandler` — there is no React context
// anywhere in this app, and the registrant (App.tsx) is mount-stable while the
// consumer (the app-to-app runtime) is not React at all.

/** What a host-served API method looks like. `args` is the caller's payload. */
export type HostApiHandler = (args: unknown, ctx: HostApiCallContext) => Promise<unknown>;

export interface HostApiCallContext {
    /** The `.aip` app that made the call, when the call came from an app. */
    callerAppId?: string;
    /** The caller's timeout, so a long-running method can bound its own waits. */
    timeoutMs?: number;
}

/** appId → method → handler. */
const handlers = new Map<string, Map<string, HostApiHandler>>();

/**
 * Serve `method` on `appId` from the host instead of from the app's frame.
 *
 * 🔴 The MANIFEST still governs which methods exist. `callAppApi` validates the
 * method against the service's `apiExports` and enforces the caller's
 * `apiRequests` declaration BEFORE consulting this registry, so registering a
 * handler cannot widen a service's public surface or bypass a permission — it
 * only changes who executes an already-declared, already-authorized call.
 *
 * Returns an unregister function (for tests, and for a future hot-swap).
 */
export const registerHostApi = (appId: string, method: string, handler: HostApiHandler): (() => void) => {
    let byMethod = handlers.get(appId);
    if (!byMethod) {
        byMethod = new Map();
        handlers.set(appId, byMethod);
    }
    byMethod.set(method, handler);
    return () => {
        const current = handlers.get(appId);
        if (!current) return;
        // Only remove OUR handler — a later registration for the same method
        // must not be torn down by an earlier registrant's disposer (App.tsx
        // re-registers on remount, and StrictMode double-invokes effects).
        if (current.get(method) === handler) current.delete(method);
        if (current.size === 0) handlers.delete(appId);
    };
};

/** Register several methods at once; returns one disposer for all of them. */
export const registerHostApis = (
    appId: string,
    map: Readonly<Record<string, HostApiHandler>>,
): (() => void) => {
    const disposers = Object.entries(map).map(([method, handler]) => registerHostApi(appId, method, handler));
    return () => {
        for (const dispose of disposers) dispose();
    };
};

/** The host handler for this call, or null when the app's frame should serve it. */
export const hostApiHandlerFor = (appId: string, method: string): HostApiHandler | null =>
    handlers.get(appId)?.get(method) ?? null;

/** Is ANY method of this app host-served? Used to skip booting its frame. */
export const hasHostApi = (appId: string): boolean => (handlers.get(appId)?.size ?? 0) > 0;

/** Method names this app serves from the host (sorted; for diagnostics + tests). */
export const hostApiMethods = (appId: string): string[] =>
    [...(handlers.get(appId)?.keys() ?? [])].sort();

/** Test-only: drop everything. */
export const __resetHostApisForTests = (): void => {
    handlers.clear();
};
