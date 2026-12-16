// The MCP runtime — the OS-level service behind the Connect app.
//
// A module-level singleton (the useUpdateCheck pattern) that owns every MCP
// connection's live session and exposes the connected servers' tools to EVERY
// app's agent engine (Chat, Kanban, Code, Models, Connect, …):
//
//   • mcpToolDefinitions()  → ToolDefinition[] the engines append to their
//     advertised tools each turn (names namespaced `mcp_<slug>_<tool>`)
//   • isMcpToolName(name) + executeMcpToolCall(call) → the engines' dispatch
//     fallback for those names
//   • useMcpTools() → a React subscription so composer token gauges reprice
//     when servers connect/disconnect
//
// App.tsx calls initMcpRuntime() once at startup; the Connect app's UI and
// agent mutate connections through add/remove/setEnabled/reconnect here, so
// there is exactly one source of truth for what's connected.
//
// 🔴 CROSS-WINDOW SYNC. A second window is a second webview with its own JS
// world — its own runtime, its own sessions — sharing only the on-disk
// mcp-connections.json (Application Support, write_safe_data). So every
// durable mutation here also broadcasts on lib/singletonSync.ts's
// `singleton-changed` bus (store 'mcp'), and every window re-reads +
// reconciles on receipt (syncMcpFromDisk): added servers are adopted and
// connected, removed ones dropped, enabled/transport changes honored — all
// without a relaunch. The Connect page, the gauge's Manage-tools toggles and
// the Connect agent all mutate through this module, so all of them propagate.

import { useSyncExternalStore } from 'react';
import type { ToolCall, ToolDefinition } from './ollama';
import {
    callMcpTool,
    closeMcpSession,
    listMcpTools,
    loadMcpConnections,
    openMcpSession,
    saveMcpConnections,
    slugify,
    type McpConnection,
    type McpServerInfo,
    type McpSession,
    type McpToolInfo,
    type McpTransport,
} from './mcp';
import { registerTool, unregisterTool } from './globalToolsStore';
import { broadcastSingleton, onSingletonChanged } from './singletonSync';

// Connect's app id in the Global Tools Store — MCP tools are registered as
// Connect's contributions (built-in, pre-approved).
const CONNECT_APP_ID = 'com.chatoss.connect';

export type McpServerStatus = 'connecting' | 'ready' | 'error' | 'disabled';

export interface McpServerState {
    connection: McpConnection;
    status: McpServerStatus;
    error?: string;
    serverInfo?: McpServerInfo;
    tools: McpToolInfo[];
}

// ── Store ────────────────────────────────────────────────────────────────────

interface RuntimeEntry {
    state: McpServerState;
    session: McpSession | null;
}

const entries = new Map<string, RuntimeEntry>();
const listeners = new Set<() => void>();
// Immutable snapshot for useSyncExternalStore (rebuilt on every notify).
let snapshot: McpServerState[] = [];
let toolDefsSnapshot: ToolDefinition[] = [];
let initialized = false;

const notify = (): void => {
    snapshot = [...entries.values()].map((entry) => entry.state);
    toolDefsSnapshot = buildToolDefinitions();
    // Sync MCP tools into the Global Tools Store as Connect's contributions.
    // This is the generalization: MCP tools flow through the store now, and
    // the engines read from getGlobalTools(). We unregister first, then
    // re-register, so disconnected servers' tools are removed.
    void syncMcpToolsToGlobalStore();
    for (const listener of listeners) listener();
};

/** Register the current MCP tool defs into the Global Tools Store as Connect's
 *  (built-in, pre-approved) contributions. Idempotent — unregisters first. */
let syncInProgress = false;
const syncMcpToolsToGlobalStore = async (): Promise<void> => {
    if (syncInProgress) return; // avoid re-entrancy
    syncInProgress = true;
    try {
        unregisterTool(CONNECT_APP_ID);
        for (const def of toolDefsSnapshot) {
            await registerTool(def, CONNECT_APP_ID);
        }
    } finally {
        syncInProgress = false;
    }
};

export const subscribeMcpRuntime = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
};

export const getMcpServers = (): McpServerState[] => snapshot;

/** React hook: the live server list (re-renders on connect/disconnect). */
export const useMcpServers = (): McpServerState[] =>
    useSyncExternalStore(subscribeMcpRuntime, getMcpServers, getMcpServers);

/** React hook: the advertised MCP tool definitions (for token gauges). */
export const useMcpTools = (): ToolDefinition[] =>
    useSyncExternalStore(subscribeMcpRuntime, mcpToolDefinitions, mcpToolDefinitions);

// ── Persistence + cross-window sync (the `singleton-changed` bus) ────────────
// mcp-connections.json is a write_safe_data file (NOT a SQLite content domain),
// so it rides lib/singletonSync.ts's `singleton-changed` bus like the other
// notify()-seam stores. The contract: persist the durable write, THEN broadcast
// {store:'mcp'}; every OTHER window re-reads the file and reconciles its
// runtime (see syncMcpFromDisk below). Writes are chained so two rapid
// mutations can never land out of order (the db.ts saverChains rationale — two
// async invokes may complete in reverse), and the reconcile runs through the
// same chain so it can't interleave a settled local write.
//
// The race guard: an inbound reconcile must never clobber a local mutation that
// is newer than the snapshot it read. Local mutations touch the in-memory
// entries at their START (add/reconnect only persist at the END of their
// handshake), so every mutation marks its connection first (markLocalMutation)
// and the reconcile skips any id marked after its read began — or whose write
// hasn't settled yet (pendingLocal). That keeps last-writer-wins semantics:
// the newer side of a race survives, and the next broadcast reconciles the
// other window.

let mutationSeq = 0; // local mutation clock (bumped at the START of every mutation)
const localSeq = new Map<string, number>(); // connection id → seq of its last local mutation
const pendingLocal = new Set<string>(); // ids whose local mutation hasn't hit the disk yet
let persistTail: Promise<void> = Promise.resolve();

/** Mark a connection as locally mutated. Call at the START of every mutation,
 *  before any await, so a reconcile reading the disk mid-mutation skips it. */
const markLocalMutation = (id: string): void => {
    mutationSeq += 1;
    localSeq.set(id, mutationSeq);
    pendingLocal.add(id);
};

const persist = (): void => {
    const connections = [...entries.values()].map((entry) => entry.state.connection);
    const writeSeq = mutationSeq;
    const ids = connections.map((connection) => connection.id);
    const next = persistTail.then(() => saveMcpConnections(connections));
    persistTail = next.catch(() => {
        // keep the chain alive; saveMcpConnections already logged the failure
    });
    // Announce only after the durable write settles (the sibling bus contract).
    void next.then(() => {
        // This write carried every id's mutation up to writeSeq — the disk now
        // holds them, so they no longer need the reconcile guard.
        for (const id of ids) {
            if ((localSeq.get(id) ?? 0) <= writeSeq) pendingLocal.delete(id);
        }
        broadcastSingleton('mcp');
    });
};

/** Re-read mcp-connections.json and reconcile this window's runtime with it.
 *  Another window's mutation broadcast this (store 'mcp'). Serialized behind
 *  local persist writes so settled local writes land first. */
export const syncMcpFromDisk = (): Promise<void> => {
    const next = persistTail.then(() => reconcileFromDisk());
    persistTail = next.catch(() => {});
    return next;
};

async function reconcileFromDisk(): Promise<void> {
    if (!initialized) return; // initMcpRuntime reads the same file itself
    // Capture the local mutation clock BEFORE the read: any connection mutated
    // after this point is newer than the snapshot and must not be clobbered.
    const seqAtRead = mutationSeq;
    const connections = await loadMcpConnections();
    await applyPersisted(connections, seqAtRead);
}

/** Fold the persisted connection set into the live runtime: adopt new
 *  connections (connecting them when enabled), drop removed ones, and honor
 *  enabled/transport/metadata changes — SKIPPING any connection this window
 *  mutated after the snapshot was taken (the local side is newer; its own
 *  write + broadcast reconcile the other direction). Connects are fired but
 *  NOT awaited — a slow server must not hold the write chain (connectEntry
 *  self-checks for removal/disable/transport races when the handshake returns). */
async function applyPersisted(connections: McpConnection[], seqAtRead: number): Promise<void> {
    const persistedIds = new Set(connections.map((connection) => connection.id));
    /** True when this window's own mutation of `id` is newer than the snapshot. */
    const locallyNewer = (id: string): boolean =>
        pendingLocal.has(id) || (localSeq.get(id) ?? 0) > seqAtRead;
    let changed = false;

    // 1) Drop entries another window removed (unless locally mutated since).
    for (const [id, entry] of [...entries]) {
        if (persistedIds.has(id) || locallyNewer(id)) continue;
        if (entry.session) closeMcpSession(entry.session);
        entries.delete(id);
        changed = true;
    }

    // 2) Adopt / update the persisted set (unless locally mutated since).
    const connects: Array<Promise<void>> = [];
    for (const connection of connections) {
        if (locallyNewer(connection.id)) continue;
        const entry = entries.get(connection.id);
        if (!entry) {
            const fresh: RuntimeEntry = {
                state: { connection, status: connection.enabled ? 'connecting' : 'disabled', tools: [] },
                session: null,
            };
            entries.set(connection.id, fresh);
            changed = true;
            if (connection.enabled) connects.push(connectEntry(fresh));
            continue;
        }
        const prev = entry.state.connection;
        const enabledChanged = prev.enabled !== connection.enabled;
        // A fresh parse gives every connection a NEW object, so compare the
        // transports by value; a replaced credential/token must re-handshake
        // (the persisted headers ARE the token).
        const transportChanged = !sameTransport(prev.transport, connection.transport);
        const metaChanged =
            prev.name !== connection.name || prev.slug !== connection.slug || prev.featuredId !== connection.featuredId;
        if (enabledChanged || transportChanged) {
            if (entry.session) closeMcpSession(entry.session);
            entry.session = null;
            if (!connection.enabled) {
                entry.state = { ...entry.state, connection, status: 'disabled', tools: [], error: undefined };
            } else {
                entry.state = { ...entry.state, connection, status: 'connecting', error: undefined, tools: [] };
                connects.push(connectEntry(entry));
            }
            changed = true;
        } else if (metaChanged) {
            // Identity-only change — keep the live session, refresh the metadata.
            entry.state = { ...entry.state, connection };
            changed = true;
        }
    }

    if (changed) notify();
    void Promise.allSettled(connects);
}

const sameTransport = (a: McpTransport, b: McpTransport): boolean => JSON.stringify(a) === JSON.stringify(b);

// Every window reconciles when ANY other window mutates a connection. The
// listener is registered at module load (the appRegistry/approvals pattern) and
// starts immediately — initMcpRuntime() is running in this window too, and
// reconcileFromDisk no-ops until it has.
onSingletonChanged('mcp', () => {
    void syncMcpFromDisk();
});

// ── Tool namespacing ─────────────────────────────────────────────────────────
// Tool names must satisfy the strictest provider rule (^[a-zA-Z0-9_-]{1,64}$).
// `mcp_<slug>_<tool>`; the raw tool name is kept in the map for dispatch.

const MCP_PREFIX = 'mcp_';

const sanitizeToolName = (name: string): string => name.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');

interface ToolRoute {
    connectionId: string;
    rawTool: string;
}

let toolRoutes = new Map<string, ToolRoute>();

const buildToolDefinitions = (): ToolDefinition[] => {
    const defs: ToolDefinition[] = [];
    const routes = new Map<string, ToolRoute>();
    for (const entry of entries.values()) {
        const { connection } = entry.state;
        if (!connection.enabled || entry.state.status !== 'ready') continue;
        for (const tool of entry.state.tools) {
            let advertised = `${MCP_PREFIX}${connection.slug}_${sanitizeToolName(tool.name)}`.slice(0, 64);
            // Guarantee uniqueness if truncation collides two names.
            let i = 2;
            while (routes.has(advertised)) {
                advertised = `${advertised.slice(0, 61)}_${i}`;
                i += 1;
            }
            routes.set(advertised, { connectionId: connection.id, rawTool: tool.name });
            const schema = tool.inputSchema as {
                type?: string;
                properties?: Record<string, unknown>;
                required?: string[];
            };
            defs.push({
                type: 'function',
                function: {
                    name: advertised,
                    description: `[${connection.name} MCP] ${tool.description || tool.name}`.slice(0, 1000),
                    parameters: {
                        type: 'object',
                        properties: schema?.properties ?? {},
                        // Keep `required` only when every key exists in properties
                        // (the schema invariant Gemini enforces — see AGENTS.md).
                        ...(Array.isArray(schema?.required) &&
                        schema.required.every((key) => key in (schema.properties ?? {}))
                            ? { required: schema.required }
                            : {}),
                    },
                },
            });
        }
    }
    toolRoutes = routes;
    return defs;
};

/** Every connected+enabled server's tools, namespaced for the engines. */
export const mcpToolDefinitions = (): ToolDefinition[] => toolDefsSnapshot;

export const isMcpToolName = (name: string): boolean => toolRoutes.has(name);

export interface McpToolOutcome {
    /** Fed back to the model as the tool turn. */
    result: string;
    /** Short line for the transcript's `⚙ tool — note` annotation. */
    note: string;
}

export async function executeMcpToolCall(call: ToolCall): Promise<McpToolOutcome> {
    const name = call.function?.name ?? '';
    const route = toolRoutes.get(name);
    if (!route) {
        return { result: `Error: unknown MCP tool "${name}".`, note: 'unknown MCP tool' };
    }
    const entry = entries.get(route.connectionId);
    if (!entry || !entry.session || entry.state.status !== 'ready') {
        return {
            result: `Error: the "${entry?.state.connection.name ?? 'MCP'}" server is not connected right now.`,
            note: 'server not connected',
        };
    }
    try {
        const args = (call.function?.arguments ?? {}) as Record<string, unknown>;
        const { result, isError } = await callMcpTool(entry.session, route.rawTool, args);
        const serverName = entry.state.connection.name;
        return {
            result: isError ? `Error: ${result}` : result,
            note: isError ? `${serverName}: ${result.slice(0, 120)}` : `${serverName} · ${route.rawTool}`,
        };
    } catch (err) {
        const message = (err as Error).message || 'MCP call failed';
        return { result: `Error: ${message}`, note: message.slice(0, 120) };
    }
}

// ── Connection lifecycle ─────────────────────────────────────────────────────

async function connectEntry(entry: RuntimeEntry): Promise<void> {
    const { connection } = entry.state;
    entry.state = { ...entry.state, status: 'connecting', error: undefined };
    notify();
    try {
        const { session, serverInfo, tools } = await openMcpSession(connection.transport);
        // The connection may have been removed/disabled/re-transported while we
        // handshook (a local mutation or another window's reconcile).
        const current = currentEntryFor(connection);
        if (!current) {
            closeMcpSession(session);
            return;
        }
        current.session = session;
        current.state = { ...current.state, status: 'ready', error: undefined, serverInfo, tools };
    } catch (err) {
        const current = currentEntryFor(connection);
        if (!current) return;
        current.session = null;
        current.state = {
            ...current.state,
            status: 'error',
            error: (err as Error).message || 'Connection failed',
            tools: [],
        };
    }
    notify();
}

/** The live entry for a handshake's captured connection, or null when the
 *  handshake went stale — the connection was removed, disabled, or had its
 *  transport (and with it the credential) replaced while it was in flight. */
function currentEntryFor(connection: McpConnection): RuntimeEntry | null {
    const current = entries.get(connection.id);
    if (!current || !current.state.connection.enabled) return null;
    if (!sameTransport(current.state.connection.transport, connection.transport)) return null;
    return current;
}

/** Load persisted connections and connect the enabled ones. Idempotent. */
export async function initMcpRuntime(): Promise<void> {
    if (initialized) return;
    initialized = true;
    const connections = await loadMcpConnections();
    const toConnect: RuntimeEntry[] = [];
    for (const connection of connections) {
        // An inbound cross-window sync can adopt a connection before this load
        // returns — keep the entry it already built (and connected) instead of
        // replacing it with a fresh, session-less one.
        if (entries.has(connection.id)) continue;
        const entry: RuntimeEntry = {
            state: {
                connection,
                status: connection.enabled ? 'connecting' : 'disabled',
                tools: [],
            },
            session: null,
        };
        entries.set(connection.id, entry);
        if (connection.enabled) toConnect.push(entry);
    }
    notify();
    await Promise.allSettled(toConnect.map((entry) => connectEntry(entry)));
}

export interface AddConnectionInput {
    name: string;
    transport: McpTransport;
    featuredId?: string;
}

/** Add + connect + persist. Resolves to the server state (ready or error —
 *  a failed handshake still saves the connection so the user can fix & retry,
 *  EXCEPT when `discardOnError` is set, for pre-flight validation flows). */
export async function addMcpConnection(
    input: AddConnectionInput,
    options?: { discardOnError?: boolean },
): Promise<McpServerState> {
    const baseSlug = slugify(input.name);
    // Keep slugs unique — they namespace tool names.
    let slug = baseSlug;
    let i = 2;
    const slugs = new Set([...entries.values()].map((entry) => entry.state.connection.slug));
    while (slugs.has(slug)) {
        slug = `${baseSlug}${i}`;
        i += 1;
    }
    const connection: McpConnection = {
        id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
        name: input.name.trim() || 'MCP server',
        slug,
        transport: input.transport,
        enabled: true,
        featuredId: input.featuredId,
        createdAt: Date.now(),
    };
    const entry: RuntimeEntry = {
        state: { connection, status: 'connecting', tools: [] },
        session: null,
    };
    markLocalMutation(connection.id);
    entries.set(connection.id, entry);
    notify();
    await connectEntry(entry);
    const finalState = entries.get(connection.id)?.state ?? entry.state;
    if (finalState.status === 'error' && options?.discardOnError) {
        // Nothing is persisted for a discarded connection — drop the mutation
        // guard too (a reconcile has nothing to protect; the id never hits disk).
        entries.delete(connection.id);
        pendingLocal.delete(connection.id);
        notify();
        return finalState;
    }
    persist();
    return finalState;
}

export function removeMcpConnection(id: string): boolean {
    const entry = entries.get(id);
    if (!entry) return false;
    markLocalMutation(id);
    if (entry.session) closeMcpSession(entry.session);
    entries.delete(id);
    persist();
    notify();
    return true;
}

export async function setMcpEnabled(id: string, enabled: boolean): Promise<boolean> {
    const entry = entries.get(id);
    if (!entry) return false;
    if (entry.state.connection.enabled === enabled) return true;
    markLocalMutation(id);
    entry.state = {
        ...entry.state,
        connection: { ...entry.state.connection, enabled },
    };
    if (!enabled) {
        if (entry.session) closeMcpSession(entry.session);
        entry.session = null;
        entry.state = { ...entry.state, status: 'disabled', tools: [], error: undefined };
        persist();
        notify();
        return true;
    }
    persist();
    await connectEntry(entry);
    return true;
}

export async function reconnectMcp(id: string): Promise<McpServerState | null> {
    const entry = entries.get(id);
    if (!entry) return null;
    markLocalMutation(id);
    if (entry.session) closeMcpSession(entry.session);
    entry.session = null;
    if (!entry.state.connection.enabled) {
        entry.state = { ...entry.state, connection: { ...entry.state.connection, enabled: true } };
    }
    await connectEntry(entry);
    // Every mutation path persists + broadcasts (re-writing identical bytes on a
    // plain reconnect is harmless); other windows reconcile to the same no-op.
    persist();
    return entries.get(id)?.state ?? null;
}

/** Re-list a connected server's tools (a cheap liveness test). */
export async function testMcpConnection(id: string): Promise<{ ok: boolean; message: string }> {
    const entry = entries.get(id);
    if (!entry) return { ok: false, message: 'No such server.' };
    if (!entry.session || entry.state.status !== 'ready') {
        return { ok: false, message: `"${entry.state.connection.name}" is not connected (${entry.state.status}).` };
    }
    try {
        const tools = await listMcpTools(entry.session);
        entry.state = { ...entry.state, tools };
        notify();
        return { ok: true, message: `"${entry.state.connection.name}" answered with ${tools.length} tools.` };
    } catch (err) {
        return { ok: false, message: (err as Error).message || 'The server did not answer.' };
    }
}
