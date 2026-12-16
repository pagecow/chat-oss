// The Global Tools Store — a registry of tool/function-call definitions
// (Ollama ToolDefinition shape) available to EVERY AI chat call across all
// apps. Built-in apps register directly (pre-approved). External apps register
// via requestRegisterTool, which surfaces an approval prompt citing the app's
// manifest toolsStoreRequests.
//
// This is the generalization of how MCP tools currently get appended in
// mcpRuntime.ts: MCP tools become one contributor to this store; app-contributed
// tools another. There is ONE path by which tools reach chat calls:
// getGlobalTools(). The chat engines append this to their per-turn tools.
//
// Architecture: module-level singleton + useSyncExternalStore. Persists to
// SQLite domain global_tools (approved set + per-app grants).
//
// See docs/architecture.md §2.2.

import { useSyncExternalStore } from 'react';
import { dbGetAll, dbUpsert, hasDesktopBridge } from './desktop';
import { requestApproval, hasAlwaysGrant } from './approvals';
import { broadcastSingleton, onSingletonChanged } from './singletonSync';
import type { ToolDefinition } from './ollama';

const DOMAIN = 'global_tools';

// ── Types ────────────────────────────────────────────────────────────────────

export interface RegisteredTool {
    def: ToolDefinition;
    /** Which app contributed this tool. */
    appId: string;
    /** When it was registered (ms epoch). */
    registeredAt: number;
    /** 'builtin' for pre-approved, 'user' for user-approved. */
    approvedBy: string;
}

interface StoredTool {
    def: ToolDefinition;
    appId: string;
    registeredAt: number;
    approvedBy: string;
}

// ── In-memory store + subscription ───────────────────────────────────────────
// Map key = `${appId}::${toolName}` so an app can't shadow another's tool and
// unregister is scoped per-app.

const tools = new Map<string, RegisteredTool>();
const listeners = new Set<() => void>();
let loaded = false;

const notify = (): void => {
    for (const listener of listeners) listener();
};

const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
};

const toolKey = (appId: string, toolName: string): string => `${appId}::${toolName}`;

let cachedDefs: ToolDefinition[] = [];
const recomputeDefs = (): void => {
    cachedDefs = [...tools.values()].map((t) => t.def);
};

const getSnapshot = (): ToolDefinition[] => cachedDefs;

/** Load all registered tools from SQLite on first use. Idempotent. */
export const initGlobalToolsStore = async (): Promise<void> => {
    if (loaded) return;
    loaded = true;
    if (!hasDesktopBridge()) return;
    try {
        const rows = await dbGetAll(DOMAIN);
        for (const row of rows) {
            try {
                const parsed = JSON.parse(row) as StoredTool;
                if (parsed?.def?.function?.name && parsed.appId) {
                    tools.set(toolKey(parsed.appId, parsed.def.function.name), {
                        def: parsed.def,
                        appId: parsed.appId,
                        registeredAt: parsed.registeredAt,
                        approvedBy: parsed.approvedBy,
                    });
                }
            } catch {
                // skip malformed
            }
        }
        recomputeDefs();
        notify();
    } catch {
        // desktop bridge may be unavailable
    }
};

/** Reload the whole tool registry from SQLite (cross-window sync — another window
 *  registered/unregistered an app's tools). Swaps the map after the read, then
 *  recomputes the advertised defs and notifies. */
const reloadGlobalTools = async (): Promise<void> => {
    if (!hasDesktopBridge()) return;
    try {
        const rows = await dbGetAll(DOMAIN);
        tools.clear();
        for (const row of rows) {
            try {
                const parsed = JSON.parse(row) as StoredTool;
                if (parsed?.def?.function?.name && parsed.appId) {
                    tools.set(toolKey(parsed.appId, parsed.def.function.name), {
                        def: parsed.def,
                        appId: parsed.appId,
                        registeredAt: parsed.registeredAt,
                        approvedBy: parsed.approvedBy,
                    });
                }
            } catch {
                // skip malformed
            }
        }
        loaded = true;
    } catch {
        // leave the last-known registry on a read error
    }
    recomputeDefs();
    notify();
};

onSingletonChanged('globalTools', () => void reloadGlobalTools());

// ── Persistence ──────────────────────────────────────────────────────────────

const persist = async (tool: RegisteredTool): Promise<void> => {
    if (!hasDesktopBridge()) return;
    const row: StoredTool = {
        def: tool.def,
        appId: tool.appId,
        registeredAt: tool.registeredAt,
        approvedBy: tool.approvedBy,
    };
    try {
        await dbUpsert(DOMAIN, toolKey(tool.appId, tool.def.function.name), JSON.stringify(row));
    } catch {
        // non-fatal
    }
};

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Register a tool — for BUILT-IN apps (pre-approved). External apps must use
 * requestRegisterTool instead.
 */
export const registerTool = async (def: ToolDefinition, appId: string): Promise<void> => {
    const tool: RegisteredTool = {
        def,
        appId,
        registeredAt: Date.now(),
        approvedBy: 'builtin',
    };
    tools.set(toolKey(appId, def.function.name), tool);
    recomputeDefs();
    notify();
    await persist(tool);
    broadcastSingleton('globalTools');
};

/**
 * Request to register a tool — for EXTERNAL apps. Surfaces an approval prompt
 * citing the app's manifest toolsStoreRequests. Returns true on success, false
 * if denied.
 */
export const requestRegisterTool = async (
    def: ToolDefinition,
    appId: string,
    appName: string,
    justification: { description: string; why: string },
): Promise<boolean> => {
    const alreadyGranted = await hasAlwaysGrant(appId, 'toolsStore', def.function.name);
    if (!alreadyGranted) {
        const decision = await requestApproval({
            appId,
            appName,
            capability: 'toolsStore',
            scope: def.function.name,
            what: `Register the tool "${def.function.name}" (${justification.description})`,
            why: justification.why,
        });
        if (decision === 'denied') return false;
    }

    const tool: RegisteredTool = {
        def,
        appId,
        registeredAt: Date.now(),
        approvedBy: 'user',
    };
    tools.set(toolKey(appId, def.function.name), tool);
    recomputeDefs();
    notify();
    await persist(tool);
    broadcastSingleton('globalTools');
    return true;
};

/** Unregister ALL tools contributed by an app. */
export const unregisterTool = (appId: string): void => {
    let changed = false;
    for (const key of [...tools.keys()]) {
        if (key.startsWith(`${appId}::`)) {
            tools.delete(key);
            changed = true;
        }
    }
    if (changed) {
        recomputeDefs();
        notify();
        // Best-effort: also remove from SQLite, THEN tell other windows to reload.
        if (hasDesktopBridge()) {
            void (async () => {
                try {
                    const rows = await dbGetAll(DOMAIN);
                    for (const row of rows) {
                        try {
                            const parsed = JSON.parse(row) as StoredTool;
                            if (parsed.appId === appId) {
                                const { dbDelete } = await import('./desktop');
                                await dbDelete(DOMAIN, toolKey(appId, parsed.def.function.name));
                            }
                        } catch {
                            // skip
                        }
                    }
                } catch {
                    // non-fatal
                }
                broadcastSingleton('globalTools');
            })();
        }
    }
};

/** Get all globally-registered tool definitions (the list engines append). */
export const getGlobalTools = (): ToolDefinition[] => cachedDefs;

// ── App-contributed tools: definitions + LIVE executors ─────────────────────
// Definitions persist (approvedBy 'user' = registered by an installed .aip
// app through the approval flow; 'builtin' rows are Connect's MCP sync, which
// engines advertise separately via mcpToolDefinitions). EXECUTORS live only
// while the owning app's session is open — the app runtime registers the
// app's handler on approval and tears it down on close. A call to a tool
// whose app is closed gets an honest error, not silence.

const executors = new Map<string, (argsJson: string) => Promise<string>>();

/** Definitions contributed by installed apps (what the engines advertise). */
export const appToolDefinitions = (): ToolDefinition[] =>
    [...tools.values()].filter((t) => t.approvedBy === 'user').map((t) => t.def);

/** Is this tool name an installed app's global tool? */
export const isAppToolName = (name: string): boolean =>
    [...tools.values()].some((t) => t.approvedBy === 'user' && t.def.function.name === name);

/** Attach a live executor for an app's registered tool (runtime session open). */
export const registerToolExecutor = (
    appId: string,
    toolName: string,
    exec: (argsJson: string) => Promise<string>,
): void => {
    executors.set(toolKey(appId, toolName), exec);
};

/** Detach ALL of an app's executors (runtime session closed). Definitions stay. */
export const unregisterToolExecutors = (appId: string): void => {
    for (const key of [...executors.keys()]) {
        if (key.startsWith(`${appId}::`)) executors.delete(key);
    }
};

/** Execute an app-contributed global tool. Returns a tool-result string
 *  (\"Error: …\" convention on failure, matching the engines' tool executors). */
export const executeAppToolCall = async (name: string, argsJson: string): Promise<string> => {
    const entry = [...tools.values()].find((t) => t.approvedBy === 'user' && t.def.function.name === name);
    if (!entry) return `Error: no installed app provides the tool "${name}".`;
    const exec = executors.get(toolKey(entry.appId, name));
    if (!exec) {
        return `Error: the tool "${name}" is provided by an app that isn't open right now. Ask the user to open that app, then call the tool again.`;
    }
    try {
        return await exec(argsJson);
    } catch (err) {
        return `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
};

// ── React hook ───────────────────────────────────────────────────────────────

/** React hook: the global tool definitions (re-renders on register/unregister). */
export const useGlobalTools = (): ToolDefinition[] =>
    useSyncExternalStore(subscribe, getSnapshot, getSnapshot);