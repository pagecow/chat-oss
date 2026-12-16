// MCP (Model Context Protocol) client — the protocol layer for the Connect app.
//
// Talks JSON-RPC to MCP servers over two transports, both bridged through Rust
// (src-tauri/src/mcp.rs) because the webview can neither bypass CORS nor spawn
// processes:
//   • http  — Streamable HTTP: POST each JSON-RPC message; the response body is
//             plain JSON or an SSE stream containing the response event. The
//             Mcp-Session-Id header from initialize is echoed on later calls.
//   • stdio — a local child process (`npx some-mcp-server`) speaking
//             line-delimited JSON-RPC.
//
// The protocol surface is deliberately tiny — initialize, notifications/
// initialized, tools/list, tools/call — because tools are all ChatOSS consumes
// today. Connections (with their tokens) persist in Application Support via
// write_safe_data (same home as cloud-session.json), NOT in localStorage.
//
// lib/mcpRuntime.ts owns the live sessions and exposes connected servers'
// tools to every app's agent engine.

import { invoke } from '@tauri-apps/api/core';
import { hasDesktopBridge, readSafeData, writeSafeData } from './desktop';

export const MCP_PROTOCOL_VERSION = '2025-06-18';

// ── Connection model ─────────────────────────────────────────────────────────

export interface McpHttpTransport {
    kind: 'http';
    url: string;
    /** Extra request headers — the bearer token lives here as `Authorization`. */
    headers?: Record<string, string>;
}

export interface McpStdioTransport {
    kind: 'stdio';
    command: string;
    args: string[];
    env?: Record<string, string>;
}

export type McpTransport = McpHttpTransport | McpStdioTransport;

export interface McpConnection {
    id: string;
    /** Display name ("GitHub"). */
    name: string;
    /** Tool-name prefix segment — short, lowercase, [a-z0-9_]. */
    slug: string;
    transport: McpTransport;
    /** Enabled connections advertise their tools to every app's agent. */
    enabled: boolean;
    /** Set when created from the featured catalog (lib/connectCatalog.ts). */
    featuredId?: string;
    createdAt: number;
}

export const slugify = (name: string): string => {
    const slug = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 16);
    return slug || 'server';
};

// ── Persistence (Application Support; localStorage in the browser preview) ──

const CONNECTIONS_FILE = 'mcp-connections.json';
const CONNECTIONS_LS_KEY = 'chatoss.mcp.connections.v1';

export async function loadMcpConnections(): Promise<McpConnection[]> {
    try {
        if (hasDesktopBridge()) {
            const raw = await readSafeData(CONNECTIONS_FILE);
            if (!raw) return [];
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed?.connections) ? (parsed.connections as McpConnection[]) : [];
        }
        const raw = localStorage.getItem(CONNECTIONS_LS_KEY);
        const parsed = raw ? JSON.parse(raw) : null;
        return Array.isArray(parsed) ? (parsed as McpConnection[]) : [];
    } catch {
        return [];
    }
}

export async function saveMcpConnections(connections: readonly McpConnection[]): Promise<void> {
    try {
        if (hasDesktopBridge()) {
            await writeSafeData(CONNECTIONS_FILE, JSON.stringify({ connections }, null, 2));
        } else {
            localStorage.setItem(CONNECTIONS_LS_KEY, JSON.stringify(connections));
        }
    } catch (err) {
        console.error('[chatoss] failed to save MCP connections:', err);
    }
}

// ── Protocol types ───────────────────────────────────────────────────────────

export interface McpToolInfo {
    name: string;
    description: string;
    /** JSON Schema for the tool's arguments (MCP `inputSchema`). */
    inputSchema: Record<string, unknown>;
}

export interface McpServerInfo {
    name?: string;
    version?: string;
}

interface JsonRpcResponse {
    jsonrpc?: string;
    id?: number | string;
    result?: unknown;
    error?: { code?: number; message?: string };
}

/** A live protocol session: transport + the identifiers needed to keep talking. */
export interface McpSession {
    transport: McpTransport;
    /** Streamable-HTTP session header value, when the server issued one. */
    httpSessionId: string | null;
    /** Rust-side stdio session id. */
    stdioSessionId: string | null;
    nextRequestId: number;
}

// ── Transport plumbing ───────────────────────────────────────────────────────

interface McpHttpResponse {
    status: number;
    contentType: string;
    body: string;
    sessionId: string | null;
}

/** Pull the JSON-RPC response for `id` out of an HTTP body that may be plain
 *  JSON or an SSE stream (`data: {...}` events). */
const parseHttpRpcResponse = (raw: McpHttpResponse, id: number): JsonRpcResponse => {
    const tryParse = (text: string): JsonRpcResponse | null => {
        try {
            const value = JSON.parse(text) as JsonRpcResponse | JsonRpcResponse[];
            const list = Array.isArray(value) ? value : [value];
            return list.find((entry) => entry?.id === id) ?? null;
        } catch {
            return null;
        }
    };
    if (raw.contentType.includes('text/event-stream')) {
        // SSE frames: lines of `data: <json>` separated by blank lines. The
        // response for our request id is one of the data events.
        for (const line of raw.body.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const parsed = tryParse(trimmed.slice(5).trim());
            if (parsed) return parsed;
        }
        throw new Error('The server\'s SSE response did not include a result for this request.');
    }
    const parsed = tryParse(raw.body);
    if (parsed) return parsed;
    throw new Error(
        raw.status >= 400
            ? `The server answered HTTP ${raw.status}: ${raw.body.slice(0, 300)}`
            : `The server sent an unparseable response: ${raw.body.slice(0, 300)}`,
    );
};

const CALL_TIMEOUT_MS = 120_000;
const SETUP_TIMEOUT_MS = 30_000;

async function rpcRequest(
    session: McpSession,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
): Promise<unknown> {
    const id = session.nextRequestId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });

    let response: JsonRpcResponse;
    if (session.transport.kind === 'http') {
        const headers: Record<string, string> = { ...(session.transport.headers ?? {}) };
        if (session.httpSessionId) headers['Mcp-Session-Id'] = session.httpSessionId;
        headers['MCP-Protocol-Version'] = MCP_PROTOCOL_VERSION;
        const raw = await invoke<McpHttpResponse>('mcp_http_request', {
            url: session.transport.url,
            body: payload,
            headers,
            timeoutMs,
        });
        if (raw.sessionId) session.httpSessionId = raw.sessionId;
        if (raw.status === 401 || raw.status === 403) {
            throw new Error(
                `The server rejected the credentials (HTTP ${raw.status}). Check the token and reconnect.`,
            );
        }
        response = parseHttpRpcResponse(raw, id);
    } else {
        if (!session.stdioSessionId) throw new Error('The MCP server process is not running — reconnect it.');
        const line = await invoke<string>('mcp_stdio_request', {
            session: session.stdioSessionId,
            payload,
            requestId: JSON.stringify(id),
            timeoutMs,
        });
        response = JSON.parse(line) as JsonRpcResponse;
    }

    if (response.error) {
        throw new Error(response.error.message || `MCP error ${response.error.code ?? ''}`.trim());
    }
    return response.result;
}

async function rpcNotify(session: McpSession, method: string): Promise<void> {
    const payload = JSON.stringify({ jsonrpc: '2.0', method });
    if (session.transport.kind === 'http') {
        const headers: Record<string, string> = { ...(session.transport.headers ?? {}) };
        if (session.httpSessionId) headers['Mcp-Session-Id'] = session.httpSessionId;
        headers['MCP-Protocol-Version'] = MCP_PROTOCOL_VERSION;
        await invoke<McpHttpResponse>('mcp_http_request', {
            url: session.transport.url,
            body: payload,
            headers,
            timeoutMs: SETUP_TIMEOUT_MS,
        }).catch(() => {
            // Some servers answer notifications with 202/empty, others error on
            // them — the notification is best-effort either way.
        });
    } else if (session.stdioSessionId) {
        await invoke('mcp_stdio_notify', { session: session.stdioSessionId, payload }).catch(() => {});
    }
}

// ── Session lifecycle ────────────────────────────────────────────────────────

/** Open a session: start the transport, run the initialize handshake, and list
 *  the server's tools. Throws with a readable message on any failure. */
export async function openMcpSession(
    transport: McpTransport,
): Promise<{ session: McpSession; serverInfo: McpServerInfo; tools: McpToolInfo[] }> {
    if (!hasDesktopBridge()) {
        throw new Error('MCP servers need the desktop app (the browser preview has no MCP bridge).');
    }
    const session: McpSession = {
        transport,
        httpSessionId: null,
        stdioSessionId: null,
        nextRequestId: 1,
    };

    if (transport.kind === 'stdio') {
        session.stdioSessionId = await invoke<string>('mcp_stdio_start', {
            command: transport.command,
            args: transport.args,
            env: transport.env ?? {},
        });
    }

    try {
        const initResult = (await rpcRequest(
            session,
            'initialize',
            {
                protocolVersion: MCP_PROTOCOL_VERSION,
                capabilities: {},
                clientInfo: { name: 'ChatOSS', version: '1.0' },
            },
            SETUP_TIMEOUT_MS,
        )) as { serverInfo?: McpServerInfo } | undefined;

        await rpcNotify(session, 'notifications/initialized');

        const tools = await listMcpTools(session);
        return { session, serverInfo: initResult?.serverInfo ?? {}, tools };
    } catch (err) {
        // A failed handshake must not leak the child process.
        closeMcpSession(session);
        throw err;
    }
}

export async function listMcpTools(session: McpSession): Promise<McpToolInfo[]> {
    const result = (await rpcRequest(session, 'tools/list', {}, SETUP_TIMEOUT_MS)) as
        | { tools?: Array<{ name?: string; description?: string; inputSchema?: Record<string, unknown> }> }
        | undefined;
    return (result?.tools ?? [])
        .filter((tool) => typeof tool.name === 'string' && tool.name.length > 0)
        .map((tool) => ({
            name: tool.name as string,
            description: tool.description ?? '',
            inputSchema:
                tool.inputSchema && typeof tool.inputSchema === 'object'
                    ? tool.inputSchema
                    : { type: 'object', properties: {} },
        }));
}

// Tool results can be huge (whole API payloads) — clip so a few calls can't
// blow out a small local context window (same policy as lib/webTools.ts).
const TOOL_RESULT_CHARS = 12_000;
const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max)}\n…[truncated]`);

export async function callMcpTool(
    session: McpSession,
    tool: string,
    args: Record<string, unknown>,
): Promise<{ result: string; isError: boolean }> {
    const result = (await rpcRequest(session, 'tools/call', { name: tool, arguments: args }, CALL_TIMEOUT_MS)) as
        | {
              content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>;
              isError?: boolean;
          }
        | undefined;

    const parts: string[] = [];
    for (const item of result?.content ?? []) {
        if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
        else if (item.type === 'image') parts.push(`[image content (${item.mimeType ?? 'image'}) omitted]`);
        else if (item.type === 'resource' || item.type === 'resource_link') parts.push('[resource content omitted]');
    }
    const text = parts.join('\n').trim() || '(the tool returned no text content)';
    return { result: clip(text, TOOL_RESULT_CHARS), isError: result?.isError === true };
}

export function closeMcpSession(session: McpSession): void {
    if (session.stdioSessionId) {
        void invoke('mcp_stdio_stop', { session: session.stdioSessionId }).catch(() => {});
        session.stdioSessionId = null;
    }
    // HTTP sessions are stateless from our side; nothing to tear down.
}
