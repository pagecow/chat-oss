// The Connect app's featured-connector catalog: big-name MCP servers the user
// can set up with one Connect button. Each entry carries the official hosted
// endpoint (or the stdio command for servers with no hosted endpoint) plus the
// credential the connect sheet should ask for. Endpoints are verified at
// connect time (initialize + tools/list), so a wrong/expired token surfaces the
// server's own error rather than a fake success.

import type { McpTransport } from './mcp';

export interface FeaturedConnector {
    id: string;
    name: string;
    description: string;
    /** What the credential field asks for; absent → no credential needed. */
    authLabel?: string;
    /** One-line pointer to where the credential comes from. */
    authHelp?: string;
    /** "Get a token" link opened externally. */
    helpUrl?: string;
    /** Extra note shown in the connect sheet (requirements, first-run behavior). */
    note?: string;
    /** Build the transport from the entered credential (empty string if none). */
    buildTransport: (credential: string) => McpTransport;
}

export const FEATURED_CONNECTORS: FeaturedConnector[] = [
    {
        id: 'github',
        name: 'GitHub',
        description: 'Repos, issues, pull requests, and code search.',
        authLabel: 'Personal access token',
        authHelp: 'Create a personal access token with the repo scopes you want the agent to reach.',
        helpUrl: 'https://github.com/settings/tokens',
        buildTransport: (credential) => ({
            kind: 'http',
            url: 'https://api.githubcopilot.com/mcp/',
            headers: { Authorization: `Bearer ${credential}` },
        }),
    },
    {
        id: 'stripe',
        name: 'Stripe',
        description: 'Payments, customers, subscriptions, and invoices.',
        authLabel: 'Stripe secret key',
        authHelp: 'Use a restricted key if you want to scope what the agent can do.',
        helpUrl: 'https://dashboard.stripe.com/apikeys',
        buildTransport: (credential) => ({
            kind: 'http',
            url: 'https://mcp.stripe.com',
            headers: { Authorization: `Bearer ${credential}` },
        }),
    },
    {
        id: 'vercel',
        name: 'Vercel',
        description: 'Deployments, projects, domains, and logs.',
        authLabel: 'Vercel access token',
        authHelp: 'Create an access token in your Vercel account settings.',
        helpUrl: 'https://vercel.com/account/settings/tokens',
        buildTransport: (credential) => ({
            kind: 'http',
            url: 'https://mcp.vercel.com',
            headers: { Authorization: `Bearer ${credential}` },
        }),
    },
    {
        id: 'supabase',
        name: 'Supabase',
        description: 'Postgres databases, auth, storage, and edge functions.',
        authLabel: 'Personal access token',
        authHelp: 'Create a personal access token in your Supabase dashboard.',
        helpUrl: 'https://supabase.com/dashboard/account/tokens',
        buildTransport: (credential) => ({
            kind: 'http',
            url: 'https://mcp.supabase.com/mcp',
            headers: { Authorization: `Bearer ${credential}` },
        }),
    },
    {
        // Resend's hosted MCP server (https://resend.com/docs/mcp-server) speaks
        // Streamable HTTP at https://mcp.resend.com/mcp. It prefers OAuth, but its
        // docs bless exactly the pattern this sheet implements for headless
        // clients: "pass a Resend API key as a Bearer token instead" — so the
        // connect sheet asks for the API key and sends it as the Bearer token.
        id: 'resend',
        name: 'Resend',
        description: 'Transactional email — send, contacts, domains, broadcasts, and logs.',
        authLabel: 'Resend API key',
        authHelp: 'Create an API key in your Resend dashboard (keys start with re_).',
        helpUrl: 'https://dashboard.resend.com/api-keys',
        note: 'Sending from a custom domain needs that domain verified in Resend first.',
        buildTransport: (credential) => ({
            kind: 'http',
            url: 'https://mcp.resend.com/mcp',
            headers: { Authorization: `Bearer ${credential}` },
        }),
    },
    {
        // Google's OFFICIAL remote Gmail MCP server (developer preview, part of
        // the Google Workspace Developer Preview Program). Endpoint + auth were
        // probed live at implementation time: GET → 405 (POST-only); initialize
        // → 200 (`StatelessServer`/ESF, protocolVersion 2025-06-18); tools/list
        // with a bogus Bearer → HTTP 401, which lib/mcp.ts's rpcRequest turns
        // into "rejected the credentials" — so the connect sheet's live
        // handshake DOES catch a bad/expired token; tools/call with a bogus
        // Bearer → 401 + "Request had invalid authentication credentials.
        // Expected OAuth 2 access token…". Google documents the same shape:
        // `curl … --header 'Authorization: Bearer YOUR_ACCESS_TOKEN'`
        // (developers.google.com/workspace/gmail/api/reference/mcp). Auth is
        // OAuth 2.0: the user needs a Google Cloud project with the Gmail MCP
        // API enabled, and access tokens expire after ~1 hour.
        id: 'gmail',
        name: 'Gmail',
        description: 'Read, search, draft, and label email in your Gmail account.',
        authLabel: 'Google OAuth access token',
        authHelp: 'Enable the Gmail MCP API in a Google Cloud project, then paste an OAuth 2.0 access token with the gmail.readonly + gmail.compose scopes.',
        helpUrl: 'https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server',
        note: 'Developer preview — needs a Google Cloud project with the Gmail MCP API enabled. Access tokens expire after about an hour; remove the connection and connect again with a fresh token when tools start failing.',
        buildTransport: (credential) => ({
            kind: 'http',
            url: 'https://gmailmcp.googleapis.com/mcp/v1',
            headers: { Authorization: `Bearer ${credential}` },
        }),
    },
    {
        // Expo's OFFICIAL remote MCP server (https://docs.expo.dev/mcp/) —
        // Streamable HTTP at https://mcp.expo.dev/mcp. The docs present OAuth
        // as the flow for Claude/Cursor/VS Code/Codex, but the server ALSO
        // accepts an Expo access token (expo.dev/settings/access-tokens) as a
        // Bearer credential — the shape this sheet implements, proven live by
        // a ChatOSS connection that lists 25 tools. Auth is enforced at the
        // HTTP layer; probed live at implementation time: GET (no auth) →
        // HTTP 401 `{"error":"invalid_token","error_description":"Missing
        // Authorization header"}`; POST initialize with no Authorization → the
        // same 401; POST initialize with a bogus Bearer → HTTP 401
        // `{"error":"invalid_token","error_description":"The access token is
        // not a valid Expo access token"}`. lib/mcp.ts's rpcRequest turns any
        // 401/403 into "rejected the credentials", so the connect sheet's live
        // handshake DOES catch a bad/expired token.
        //
        // An Expo account is required. Docs/package/EAS tools are server-side
        // and work as soon as the handshake succeeds; simulator screenshots
        // and React Native DevTools need a local dev server with the expo-mcp
        // package + EXPO_UNSTABLE_MCP_SERVER=1 (see note).
        id: 'expo',
        name: 'Expo',
        description: 'Expo SDK docs and skills, package installs, EAS builds and workflows, TestFlight crash and feedback data.',
        authLabel: 'Expo access token',
        authHelp: 'Create an access token in your Expo account settings (an Expo account is required).',
        helpUrl: 'https://expo.dev/settings/access-tokens',
        note: 'Docs, package, and EAS tools work right away. Simulator screenshots and React Native DevTools need a local dev server: npx expo install expo-mcp --dev, then EXPO_UNSTABLE_MCP_SERVER=1 npx expo start.',
        buildTransport: (credential) => ({
            kind: 'http',
            url: 'https://mcp.expo.dev/mcp',
            headers: { Authorization: `Bearer ${credential}` },
        }),
    },
];

export const featuredById = (id: string): FeaturedConnector | undefined =>
    FEATURED_CONNECTORS.find((connector) => connector.id === id);
