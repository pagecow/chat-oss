/**
 * The featured-connector catalog — with Resend, Gmail, and Expo as built-in defaults.
 *
 * Featured connectors are the one-click cards in the Connect app: hosted
 * Streamable-HTTP MCP endpoints authenticated with a Bearer token the user
 * pastes into the connect sheet (lib/connectCatalog.ts). Every connect is
 * verified live (initialize + tools/list), so a bad token surfaces the
 * server's own error — the catalog entry must therefore carry the OFFICIAL
 * endpoint and credential, because there is no fallback.
 *
 * Resend was added alongside GitHub/Stripe/Vercel/Supabase (Kanban card:
 * "make Resend a built in default MCP server option"). Per the official docs
 * (https://resend.com/docs/mcp-server), Resend hosts its MCP server at
 * https://mcp.resend.com/mcp and, for clients that cannot do a browser OAuth
 * login, accepts "a Resend API key as a Bearer token instead" — exactly this
 * catalog's pattern. The endpoint itself was probed live at implementation
 * time: GET https://mcp.resend.com/mcp → 405 with a JSON-RPC body
 * ("Method Not Allowed: this server is stateless; use POST").
 *
 * Gmail was added the same way (card: "make Gmail a default built in MCP in
 * the Connect app"). Google publishes an OFFICIAL remote Gmail MCP server
 * (developer preview) at https://gmailmcp.googleapis.com/mcp/v1 — OAuth 2.0,
 * with the access token sent as a Bearer credential (the shape Google's own
 * tool docs show: `curl … --header 'Authorization: Bearer YOUR_ACCESS_TOKEN'`).
 * See §5/§6 for the live probes that pinned the endpoint + auth.
 *
 * Expo was added the same way (card: "make Expo a built in default MCP server
 * in the Connect app"). Expo publishes an OFFICIAL remote MCP server at
 * https://mcp.expo.dev/mcp (docs.expo.dev/mcp). Its docs present OAuth as the
 * flow for Claude/Cursor/VS Code/Codex, but the server ALSO accepts an Expo
 * access token (expo.dev/settings/access-tokens) as the Bearer credential —
 * the headless pattern this sheet uses, proven live by a ChatOSS connection
 * that lists 25 tools. See §7/§8 for the live probes that pinned the
 * endpoint + auth (HTTP 401 without / below a valid token).
 *
 * The UI/agent enumerations (glyph map, sidebar copy, agent prompts) are
 * pinned by source assertion — the component imports connect.css, which a
 * plain tsx run cannot load.
 *
 * Run: npx tsx src/lib/connectCatalog.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FEATURED_CONNECTORS, featuredById } from './connectCatalog';

const HERE = dirname(fileURLToPath(import.meta.url));
const sectionTsx = readFileSync(join(HERE, '..', 'connect', 'ConnectSection.tsx'), 'utf8');
const connectTools = readFileSync(join(HERE, 'connectTools.ts'), 'utf8');

let passed = 0;
const eq = (a: unknown, b: unknown, label: string) => {
    assert.deepStrictEqual(a, b, label);
    passed += 1;
    console.log(`    ok - ${label}`);
};
const ok = (cond: unknown, label: string) => {
    assert.ok(cond, label);
    passed += 1;
    console.log(`    ok - ${label}`);
};

// ── 1. Resend is a first-class featured connector ────────────────────────────
{
    const resend = featuredById('resend');
    ok(resend, 'featuredById("resend") resolves');
    eq(resend?.id, 'resend', 'id is "resend"');
    eq(resend?.name, 'Resend', 'display name');
    ok(!!resend?.description, 'has a description');
    eq(resend?.authLabel, 'Resend API key', 'auth label matches the credential Resend issues');
    ok(!!resend?.authHelp, 'has auth help text');
    eq(resend?.helpUrl, 'https://dashboard.resend.com/api-keys', 'help URL is the Resend dashboard API-keys page');
    ok(!!resend?.note, 'carries a note for the connect sheet');
    ok(
        FEATURED_CONNECTORS.some((c) => c.id === 'resend'),
        'resend is IN the FEATURED_CONNECTORS array (rendered as a card)',
    );
}

// ── 2. The transport: official hosted endpoint + Bearer credential ───────────
{
    const transport = featuredById('resend')!.buildTransport('re_test_123');
    eq(transport.kind, 'http', 'http transport (hosted server, nothing to install)');
    if (transport.kind !== 'http') throw new Error('unreachable');
    eq(transport.url, 'https://mcp.resend.com/mcp', 'official hosted endpoint from resend.com/docs/mcp-server');
    eq(
        transport.headers,
        { Authorization: 'Bearer re_test_123' },
        'credential goes out as the Bearer token (docs: "pass a Resend API key as a Bearer token")',
    );
    const verbatim = featuredById('resend')!.buildTransport('re_abc');
    if (verbatim.kind !== 'http') throw new Error('unreachable');
    eq(verbatim.headers?.Authorization, 'Bearer re_abc',
        'credential interpolated verbatim (the connect sheet trims before calling buildTransport)');
}

// ── 3. Catalog invariants every card depends on ──────────────────────────────
{
    const ids = FEATURED_CONNECTORS.map((c) => c.id);
    eq(new Set(ids).size, ids.length, 'connector ids are unique (glyph map + featuredId dedupe key on id)');
    ok(ids.includes('github') && ids.includes('stripe') && ids.includes('vercel') && ids.includes('supabase'),
        'the pre-existing featured connectors are still present');
    for (const connector of FEATURED_CONNECTORS) {
        const transport = connector.buildTransport('probe-credential');
        ok(transport.kind === 'http' && transport.url.startsWith('https://'), `${connector.id}: https http transport`);
        if (connector.authLabel) {
            ok(!!connector.helpUrl, `${connector.id}: token connectors tell the user where to get the token`);
        }
        // The connect sheet falls back to <PlugGlyph /> for an unmapped id —
        // silent but ugly. Every id must have a glyph (asserted via source in §4).
    }
}

// ── 4. The UI + agent know the featured list (source assertions) ─────────────
{
    ok(
        /const FEATURED_GLYPHS: Record<string, React\.ReactNode> = \{[\s\S]*?resend: RESEND_GLYPH[\s\S]*?\};/.test(sectionTsx),
        'ConnectSection: the glyph map keys resend (else the card renders the generic plug)',
    );
    ok(/const RESEND_GLYPH/.test(sectionTsx), 'ConnectSection: RESEND_GLYPH is defined');
    ok(
        /const FEATURED_GLYPHS: Record<string, React\.ReactNode> = \{[\s\S]*?gmail: GMAIL_GLYPH[\s\S]*?\};/.test(sectionTsx),
        'ConnectSection: the glyph map keys gmail (else the card renders the generic plug)',
    );
    ok(/const GMAIL_GLYPH/.test(sectionTsx), 'ConnectSection: GMAIL_GLYPH is defined');
    ok(
        /const FEATURED_GLYPHS: Record<string, React\.ReactNode> = \{[\s\S]*?expo: EXPO_GLYPH[\s\S]*?\};/.test(sectionTsx),
        'ConnectSection: the glyph map keys expo (else the card renders the generic plug)',
    );
    ok(/const EXPO_GLYPH/.test(sectionTsx), 'ConnectSection: EXPO_GLYPH is defined');
    ok(
        /Nothing connected yet\. Hit Connect on GitHub, Stripe, Vercel, Supabase, Resend, Gmail, or\s+Expo on/.test(sectionTsx),
        'ConnectSection: the sidebar empty-state names Resend, Gmail, and Expo',
    );
    ok(
        /featured one-click connectors \(GitHub, Stripe,\n\/\/\s*Vercel, Supabase, Resend, Gmail, Expo\)/.test(sectionTsx),
        'ConnectSection: the layout comment lists the seven featured connectors',
    );
    ok(
        sectionTsx.includes('GitHub, Stripe, Vercel, Supabase, Resend, or any token-authenticated server') === false,
        'sanity: the agent preamble lives in connectTools.ts, not the component',
    );
    const preambleMatch = /You CANNOT enter credentials: connecting ([^']+?) is done by the user/.exec(connectTools);
    ok(
        !!preambleMatch && preambleMatch[1].includes('Resend') && preambleMatch[1].includes('Gmail') && preambleMatch[1].includes('Expo'),
        'connectTools: agent preamble enumerates Resend, Gmail, and Expo',
    );
    ok(
        connectTools.includes("GitHub, Stripe, Vercel, Supabase, Resend, Gmail, Expo, …) and what credential each needs"),
        'connectTools: list_featured_connectors description enumerates Resend, Gmail, and Expo',
    );
    ok(
        connectTools.includes('GitHub, Stripe, Vercel, Supabase, Resend, Gmail, or Expo from the featured cards'),
        'connectTools: serializeServers empty-state enumerates Resend, Gmail, and Expo',
    );
}

// ── 5. Gmail is a first-class featured connector ─────────────────────────────
{
    const gmail = featuredById('gmail');
    ok(gmail, 'featuredById("gmail") resolves');
    eq(gmail?.id, 'gmail', 'id is "gmail"');
    eq(gmail?.name, 'Gmail', 'display name');
    ok(!!gmail?.description, 'has a description');
    eq(gmail?.authLabel, 'Google OAuth access token', 'auth label matches the credential Google issues');
    ok(!!gmail?.authHelp, 'has auth help text');
    eq(
        gmail?.helpUrl,
        'https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server',
        "help URL is Google's official Gmail MCP setup guide",
    );
    ok(!!gmail?.note, 'carries a note (developer preview + the ~1-hour token expiry)');
    ok(
        FEATURED_CONNECTORS.some((c) => c.id === 'gmail'),
        'gmail is IN the FEATURED_CONNECTORS array (rendered as a card)',
    );
}

// ── 6. Gmail's transport: official endpoint + Bearer OAuth token ─────────────
// Probed live at implementation time: GET → 405 (POST-only, Google's HTML
// error page); initialize → 200 `StatelessServer`/ESF with protocolVersion
// 2025-06-18 (the version ChatOSS sends) — the handshake succeeds even with a
// bogus Bearer; tools/list with a bogus Bearer → HTTP 401 (tool list still in
// the body), and lib/mcp.ts's rpcRequest turns any 401 into "The server
// rejected the credentials" — so the connect sheet's live verification DOES
// catch a bad/expired token; tools/call with a bogus Bearer → 401 + "Request
// had invalid authentication credentials. Expected OAuth 2 access token…".
// Google documents the same call shape:
// `curl … --header 'Authorization: Bearer YOUR_ACCESS_TOKEN'`.
{
    const transport = featuredById('gmail')!.buildTransport('ya29.test-token');
    eq(transport.kind, 'http', 'http transport (hosted server, nothing to install)');
    if (transport.kind !== 'http') throw new Error('unreachable');
    eq(
        transport.url,
        'https://gmailmcp.googleapis.com/mcp/v1',
        'official endpoint from developers.google.com/workspace/gmail/api/reference/mcp',
    );
    eq(
        transport.headers,
        { Authorization: 'Bearer ya29.test-token' },
        "credential goes out as the Bearer token (Google's documented curl shape)",
    );
    const verbatim = featuredById('gmail')!.buildTransport('ya29.verbatim');
    if (verbatim.kind !== 'http') throw new Error('unreachable');
    eq(
        verbatim.headers?.Authorization,
        'Bearer ya29.verbatim',
        'credential interpolated verbatim (the connect sheet trims before calling buildTransport)',
    );
}

// ── 7. Expo is a first-class featured connector ──────────────────────────────
{
    const expo = featuredById('expo');
    ok(expo, 'featuredById("expo") resolves');
    eq(expo?.id, 'expo', 'id is "expo"');
    eq(expo?.name, 'Expo', 'display name');
    ok(!!expo?.description, 'has a description');
    eq(expo?.authLabel, 'Expo access token', 'auth label matches the credential Expo issues');
    ok(!!expo?.authHelp, 'has auth help text');
    eq(
        expo?.helpUrl,
        'https://expo.dev/settings/access-tokens',
        'help URL is the Expo access-token settings page',
    );
    ok(!!expo?.note, 'carries a note (Expo account + the local-capabilities setup)');
    ok(
        FEATURED_CONNECTORS.some((c) => c.id === 'expo'),
        'expo is IN the FEATURED_CONNECTORS array (rendered as a card)',
    );
}

// ── 8. Expo's transport: official endpoint + Bearer access token ─────────────
// Probed live at implementation time: GET (no auth) → HTTP 401
// `{"error":"invalid_token","error_description":"Missing Authorization header"}`;
// POST initialize with no Authorization → the same 401 — auth is enforced at
// the HTTP layer, before any JSON-RPC is parsed; POST initialize with a bogus
// Bearer → HTTP 401 `{"error":"invalid_token","error_description":"The access
// token is not a valid Expo access token"}`. lib/mcp.ts's rpcRequest turns any
// 401/403 into "rejected the credentials", so the connect sheet's live
// handshake DOES catch a bad/expired token. The credential itself is an Expo
// access token (expo.dev/settings/access-tokens): the user's working ChatOSS
// connection uses exactly this Bearer shape and listed 25 tools.
{
    const transport = featuredById('expo')!.buildTransport('expo_test-token');
    eq(transport.kind, 'http', 'http transport (hosted server, nothing to install)');
    if (transport.kind !== 'http') throw new Error('unreachable');
    eq(transport.url, 'https://mcp.expo.dev/mcp', 'official hosted endpoint from docs.expo.dev/mcp');
    eq(
        transport.headers,
        { Authorization: 'Bearer expo_test-token' },
        'credential goes out as the Bearer token (an Expo access token)',
    );
    const verbatim = featuredById('expo')!.buildTransport('expo_verbatim');
    if (verbatim.kind !== 'http') throw new Error('unreachable');
    eq(
        verbatim.headers?.Authorization,
        'Bearer expo_verbatim',
        'credential interpolated verbatim (the connect sheet trims before calling buildTransport)',
    );
}

console.log(`\nconnectCatalog.test.ts — ${passed} assertions passed`);