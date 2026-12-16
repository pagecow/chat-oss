// The Connect agent's TOOLS: read + manage the user's MCP server connections
// (the state lib/mcpRuntime.ts owns). Follows the kanbanTools/modelsTools
// conventions — complete orthogonal toolset, name-addressed resolution with
// helpful miss/ambiguity errors, short "Error:"-prefixed failures.
//
// Deliberate limit, stated in the descriptions so the model explains instead of
// confabulating: the agent CANNOT enter credentials. Connecting a featured or
// token-authenticated server needs the user to paste a secret into the Connect
// page's own sheet — secrets must never flow through the chat transcript. The
// agent CAN add tokenless custom servers (a local stdio command or an open
// HTTP endpoint), and it can enable/disable/reconnect/test/remove anything.
//
// NOTE the executor is ASYNC (connect/test are network calls) — the Connect
// engine awaits execute(), unlike the sync Kanban/Models executors.

import type { ToolCall, ToolDefinition } from './ollama';
import { FEATURED_CONNECTORS } from './connectCatalog';
import {
    addMcpConnection,
    getMcpServers,
    reconnectMcp,
    removeMcpConnection,
    setMcpEnabled,
    testMcpConnection,
    type McpServerState,
} from './mcpRuntime';

// ── Prompts ──────────────────────────────────────────────────────────────────

export const CONNECT_AGENT_PREAMBLE =
    'You are the Connect assistant inside ChatOSS. You help the user wire MCP (Model Context Protocol) servers into ChatOSS: once a server is connected and enabled, its tools become available to the AI in EVERY ChatOSS app (Chat, Kanban, Code, Models, and this one). You can list servers and their tools, enable/disable/reconnect/test/remove them, and add tokenless custom servers. You CANNOT enter credentials: connecting GitHub, Stripe, Vercel, Supabase, Resend, Gmail, Expo, or any token-authenticated server is done by the user clicking Connect on this page and pasting the token there — point them to the featured cards on the right. Connected servers\' tools also appear directly in YOUR toolset (named mcp_<server>_<tool>), so you can call them to test or to do real work the user asks for.';

export const CONNECT_TOOLS_HINT =
    'Connection tools: list_servers (current connections + status), get_server_tools (one server\'s tool list), enable_server / disable_server (whether its tools are advertised to the apps), reconnect_server, test_server (liveness + tool recount), remove_server (delete the connection), list_featured_connectors (the one-click catalog), add_custom_server (tokenless HTTP or local stdio servers only). Tools named mcp_<server>_<tool> are live tools from the user\'s connected servers — call them like any other tool. Prefer tools over memory: read list_servers before you claim anything about connections.';

// Prose that CLAIMS a connection change — for the once-per-turn
// self-verification pass (same net as makesBoardClaims/makesPickerClaims).
export const makesServerClaims = (text: string): boolean =>
    /\b(enabled|disabled|removed|deleted|reconnected|connected|added)\b[^.\n]{0,80}\b(server|connection|connector|mcp)/i.test(
        text,
    );

export const buildServersVerifyPrompt = (claims: string, servers: string): string =>
    `Self-check: your last reply claimed a connection change, but no successful tool call is on record for it. The ACTUAL connections are below. If something you claimed is missing, perform it now with tools (enable_server / disable_server / remove_server / reconnect_server / add_custom_server). If everything is already correct, give the user the same summary of what you did, reworded — never end your response with just a bare confirmation word like "Verified".\n\n${servers}\n\nClaims to reconcile: ${claims}`;

// ── Tool definitions ─────────────────────────────────────────────────────────

export const connectToolDefinitions: ToolDefinition[] = [
    {
        type: 'function',
        function: {
            name: 'list_servers',
            description:
                'List the user\'s MCP server connections: name, transport, status (ready/connecting/error/disabled), tool count, and whether each is enabled for all apps. Read this before claiming anything about connections.',
            parameters: { type: 'object', properties: {} },
        },
    },
    {
        type: 'function',
        function: {
            name: 'get_server_tools',
            description: 'List one connected server\'s tools (name + description), by server name.',
            parameters: {
                type: 'object',
                properties: {
                    server: { type: 'string', description: 'The server name (e.g. "GitHub").' },
                },
                required: ['server'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'enable_server',
            description:
                'Enable a connection: reconnects it and advertises its tools to the AI in every ChatOSS app.',
            parameters: {
                type: 'object',
                properties: { server: { type: 'string', description: 'The server name.' } },
                required: ['server'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'disable_server',
            description:
                'Disable a connection: closes it and stops advertising its tools. The connection (and its credential) stays saved for re-enabling later.',
            parameters: {
                type: 'object',
                properties: { server: { type: 'string', description: 'The server name.' } },
                required: ['server'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'reconnect_server',
            description: 'Re-run a server\'s connection handshake (use after an error, or to pick up new tools).',
            parameters: {
                type: 'object',
                properties: { server: { type: 'string', description: 'The server name.' } },
                required: ['server'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'test_server',
            description: 'Liveness-check a connected server (re-lists its tools and reports the count).',
            parameters: {
                type: 'object',
                properties: { server: { type: 'string', description: 'The server name.' } },
                required: ['server'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'remove_server',
            description:
                'Delete a connection entirely (its saved credential included). The user re-connects from the featured cards or the custom form if they want it back.',
            parameters: {
                type: 'object',
                properties: { server: { type: 'string', description: 'The server name.' } },
                required: ['server'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_featured_connectors',
            description:
                'List the featured one-click connectors (GitHub, Stripe, Vercel, Supabase, Resend, Gmail, Expo, …) and what credential each needs. The USER connects these from the page — you cannot enter tokens.',
            parameters: { type: 'object', properties: {} },
        },
    },
    {
        type: 'function',
        function: {
            name: 'add_custom_server',
            description:
                'Add and connect a CUSTOM MCP server that needs NO credential: either an HTTP endpoint (url) or a local stdio command (command + args, e.g. "npx -y some-mcp-server"). For token-authenticated servers, tell the user to use the "Add custom server" button on the page instead — you must not handle secrets.',
            parameters: {
                type: 'object',
                properties: {
                    name: { type: 'string', description: 'A short display name for the server.' },
                    url: { type: 'string', description: 'HTTP transport: the MCP endpoint URL (https://…).' },
                    command: { type: 'string', description: 'stdio transport: the executable (e.g. "npx").' },
                    args: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'stdio transport: the command arguments (e.g. ["-y", "some-mcp-server"]).',
                    },
                },
                required: ['name'],
            },
        },
    },
];

// ── Executor ─────────────────────────────────────────────────────────────────

export interface ConnectToolExecutor {
    execute: (call: ToolCall) => Promise<string>;
    /** True once any tool call actually changed connection state this turn. */
    readonly mutated: boolean;
}

const STATUS_LABEL: Record<string, string> = {
    ready: 'ready',
    connecting: 'connecting…',
    error: 'ERROR',
    disabled: 'disabled',
};

export const serializeServers = (): string => {
    const servers = getMcpServers();
    const lines: string[] = [`# MCP connections (${servers.length})`];
    if (servers.length === 0) {
        lines.push(
            '(none yet — the user can connect GitHub, Stripe, Vercel, Supabase, Resend, Gmail, or Expo from the featured cards, or add a custom server)',
        );
    }
    for (const state of servers) {
        const parts = [
            `- ${state.connection.name}`,
            state.connection.transport.kind,
            STATUS_LABEL[state.status] ?? state.status,
            state.connection.enabled ? `${state.tools.length} tools → all apps` : 'not advertised',
        ];
        if (state.error) parts.push(`error: ${state.error.slice(0, 140)}`);
        lines.push(parts.join(' · '));
    }
    return lines.join('\n');
};

const resolveServer = (raw: unknown): { ok: true; state: McpServerState } | { ok: false; error: string } => {
    const needle = String(raw ?? '').trim();
    if (!needle) return { ok: false, error: 'Error: pass the server name.' };
    const servers = getMcpServers();
    const lower = needle.toLowerCase();
    const exact = servers.filter((state) => state.connection.name.toLowerCase() === lower);
    if (exact.length === 1) return { ok: true, state: exact[0] };
    const sub = servers.filter((state) => state.connection.name.toLowerCase().includes(lower));
    if (sub.length === 1) return { ok: true, state: sub[0] };
    if (sub.length > 1) {
        return {
            ok: false,
            error: `Error: "${needle}" matches ${sub.length} servers — be specific. Candidates: ${sub
                .map((state) => `"${state.connection.name}"`)
                .join(', ')}.`,
        };
    }
    return {
        ok: false,
        error: `Error: no connected server matches "${needle}". Use list_servers to see what exists.`,
    };
};

export function createConnectToolExecutor(): ConnectToolExecutor {
    let mutatedFlag = false;

    const execute = async (call: ToolCall): Promise<string> => {
        const name = call.function?.name ?? '';
        const args = (call.function?.arguments ?? {}) as Record<string, unknown>;

        switch (name) {
            case 'list_servers':
                return serializeServers();

            case 'get_server_tools': {
                const resolved = resolveServer(args.server);
                if (!resolved.ok) return resolved.error;
                const { state } = resolved;
                if (state.tools.length === 0) {
                    return `"${state.connection.name}" has no tools listed right now (status: ${state.status}${
                        state.error ? ` — ${state.error}` : ''
                    }).`;
                }
                return [
                    `${state.connection.name} — ${state.tools.length} tools (advertised as mcp_${state.connection.slug}_<tool>):`,
                    ...state.tools.map((tool) => `- ${tool.name}: ${(tool.description || '').split('\n')[0].slice(0, 140)}`),
                ].join('\n');
            }

            case 'enable_server': {
                const resolved = resolveServer(args.server);
                if (!resolved.ok) return resolved.error;
                if (resolved.state.connection.enabled && resolved.state.status === 'ready') {
                    return `"${resolved.state.connection.name}" is already enabled and connected.`;
                }
                await setMcpEnabled(resolved.state.connection.id, true);
                mutatedFlag = true;
                const after = getMcpServers().find((state) => state.connection.id === resolved.state.connection.id);
                return after?.status === 'ready'
                    ? `Enabled "${after.connection.name}" — ${after.tools.length} tools are now available in every app.`
                    : `Enabled "${resolved.state.connection.name}", but it did not connect: ${after?.error ?? 'unknown error'}`;
            }

            case 'disable_server': {
                const resolved = resolveServer(args.server);
                if (!resolved.ok) return resolved.error;
                if (!resolved.state.connection.enabled) return `"${resolved.state.connection.name}" is already disabled.`;
                await setMcpEnabled(resolved.state.connection.id, false);
                mutatedFlag = true;
                return `Disabled "${resolved.state.connection.name}" — its tools are no longer advertised to the apps.`;
            }

            case 'reconnect_server': {
                const resolved = resolveServer(args.server);
                if (!resolved.ok) return resolved.error;
                const after = await reconnectMcp(resolved.state.connection.id);
                mutatedFlag = true;
                return after?.status === 'ready'
                    ? `Reconnected "${after.connection.name}" — ${after.tools.length} tools available.`
                    : `Error: "${resolved.state.connection.name}" failed to reconnect: ${after?.error ?? 'unknown error'}`;
            }

            case 'test_server': {
                const resolved = resolveServer(args.server);
                if (!resolved.ok) return resolved.error;
                const outcome = await testMcpConnection(resolved.state.connection.id);
                return outcome.ok ? outcome.message : `Error: ${outcome.message}`;
            }

            case 'remove_server': {
                const resolved = resolveServer(args.server);
                if (!resolved.ok) return resolved.error;
                removeMcpConnection(resolved.state.connection.id);
                mutatedFlag = true;
                return `Removed "${resolved.state.connection.name}" (its saved credential included).`;
            }

            case 'list_featured_connectors':
                return [
                    'Featured one-click connectors (the USER connects these from the cards on this page):',
                    ...FEATURED_CONNECTORS.map(
                        (connector) =>
                            `- ${connector.name}: ${connector.description}${
                                connector.authLabel
                                    ? ` Needs: ${connector.authLabel} (pasted by the user, never through chat).`
                                    : ' No token needed.'
                            }`,
                    ),
                ].join('\n');

            case 'add_custom_server': {
                const serverName = String(args.name ?? '').trim();
                if (!serverName) return 'Error: pass a "name" for the server.';
                const url = String(args.url ?? '').trim();
                const command = String(args.command ?? '').trim();
                if (!url && !command) {
                    return 'Error: pass either "url" (HTTP server) or "command" (+ optional "args", stdio server).';
                }
                if (url && command) return 'Error: pass "url" OR "command", not both.';
                if (url && !/^https?:\/\//i.test(url)) return 'Error: "url" must start with http(s)://.';
                const transport = url
                    ? ({ kind: 'http', url } as const)
                    : ({
                          kind: 'stdio',
                          command,
                          args: Array.isArray(args.args) ? args.args.map(String) : [],
                      } as const);
                const state = await addMcpConnection({ name: serverName, transport }, { discardOnError: true });
                if (state.status === 'ready') {
                    mutatedFlag = true;
                    return `Connected "${state.connection.name}" — ${state.tools.length} tools are now available in every app.`;
                }
                return `Error: could not connect "${serverName}": ${state.error ?? 'unknown error'}. Nothing was saved. If this server needs a token, the user must add it via the "Add custom server" button on the page.`;
            }

            default:
                return `Error: unknown tool "${name}".`;
        }
    };

    return {
        execute,
        get mutated() {
            return mutatedFlag;
        },
    };
}
