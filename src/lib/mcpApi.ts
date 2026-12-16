// mcpApi — the host half of window.chatoss.mcp.
//
// The MCP substrate exposed to .aip apps: the SAME Rust transports the built-in
// Connect app uses (mcp_http_request for Streamable HTTP, mcp_stdio_start/
// request/notify/stop for stdio servers). An app can be a full MCP client —
// initialize → tools/list → tools/call — on top of these primitives.
//
// Approval (enforced in the bridge, not here):
//   • httpRequest — per-request approval scoped to the URL's host (the user
//     sees the exact server; local hosts are allowed because the user's
//     explicit approval IS the guard — unlike hostHttp there is no SSRF
//     block, since local MCP servers are a legitimate use case).
//   • stdioStart — per-command-prefix approval, same as terminal/process.

import { invoke } from '@tauri-apps/api/core';

export interface McpHttpResponse {
    status: number;
    contentType: string;
    body: string;
    sessionId: string | null;
}

/** Proxy one Streamable-HTTP JSON-RPC POST. Returns status/content-type/body
 *  + the Mcp-Session-Id response header (the session handshake). */
export const mcpHttpRequest = (
    url: string,
    body: string,
    headers: Record<string, string>,
    timeoutMs?: number,
): Promise<McpHttpResponse> =>
    invoke<McpHttpResponse>('mcp_http_request', {
        url,
        body,
        headers: headers ?? {},
        timeoutMs: timeoutMs ?? null,
    });

/** Spawn a stdio MCP server process (piped stdin/stdout). Returns the session id. */
export const mcpStdioStart = (
    command: string,
    args: string[],
    env: Record<string, string>,
): Promise<string> => invoke<string>('mcp_stdio_start', { command, args: args ?? [], env: env ?? {} });

/** Write one JSON-RPC request line and wait for the response with the same id. */
export const mcpStdioRequest = (
    session: string,
    payload: string,
    requestId: string,
    timeoutMs?: number,
): Promise<string> =>
    invoke<string>('mcp_stdio_request', {
        session,
        payload,
        requestId,
        timeoutMs: timeoutMs ?? null,
    });

/** Write one JSON-RPC notification line (no response expected). */
export const mcpStdioNotify = (session: string, payload: string): Promise<void> =>
    invoke('mcp_stdio_notify', { session, payload });

/** Stop a stdio MCP server session. */
export const mcpStdioStop = (session: string): Promise<void> =>
    invoke('mcp_stdio_stop', { session });
