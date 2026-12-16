// agentHttp — the Code agent's HTTP request tool (`agent_http_request`).
//
// WHY THIS EXISTS. The Claude Code session that fixed the "Server tool request
// failed" bug solved it by POSTing the exact failing request body to OpenRouter
// and bisecting fields until the failure reproduced. ChatOSS's agent could not
// do that: web_fetch is GET-only against the local daemon, hostHttp belongs to
// published .aip apps, and the only generic HTTP path left was pasting curl
// commands (with live API keys) through the run_command approval card. So every
// provider-400 investigation had to reason from error STRINGS — and provider
// error strings routinely name the wrong subsystem ("Server tool request
// failed" was actually tool_choice:'required'; see AGENTS.md). This tool gives
// the agent the physical experiment that makes those bugs diagnosable: issue
// the real request, read the real response, bisect.
//
// SECURITY MODEL (three layers, all here or in the Rust side):
//   1. The agent can ALREADY reach any public URL via run_command (curl) — this
//      tool does not grant new reach, it makes the existing reach safe and
//      observable: secrets are redacted from the transcript BEFORE the result
//      is recorded, so an API key never enters conversation history or a
//      cloud model's context.
//   2. Only the agent (built-in Code engine) uses it — never .aip apps. There
//      is no allowlist to widen; the approval card is the gate.
//   3. The SSRF guard lives in Rust (`agent_http_request` in main.rs): public
//      IPs only (same http_ip_blocked as hostHttp), connection pinned to the
//      vetted IP, redirects NOT followed, 30s timeout, 25 MB response cap.
//
// Every pure piece of the request/response shaping lives here so a bare
// `npx tsx` test can cover it — the Tauri bridge is injected as `transport`.
// The handler (code/turn/httpHandler.ts) owns gating, approval and the
// transcript annotation; the schema lives in codeAgentTools.ts.

/** The transport interface — the Tauri invoke in production, a stub in tests. */
export interface AgentHttpTransport {
    /** Request with a custom method/headers/body. GET-only must pass undefined. */
    request(req: {
        url: string;
        method: string | null;
        headers: Record<string, string> | null;
        body: string | null;
    }): Promise<{ status: number; headers: Record<string, string>; body: string }>;
    /** Plain GET (the common case) — no method/body needed. */
    get(url: string): Promise<{ status: number; headers: Record<string, string>; body: string }>;
}

export interface AgentHttpResult {
    status: number;
    headers: Record<string, string>;
    body: string;
    /** The body after secret redaction — what may enter the transcript. */
    redactedBody: string;
    /** Redaction markers, for the "🔒 [redacted …]" annotation. */
    redactions: number;
}

// Header names and key-ish tokens that can carry credentials.
const SECRET_HEADER_RE =
    /^(authorization|proxy-authorization|x-api-key|api-key|x-auth-token|token|secret|cookie|set-cookie)$/i;

const SECRET_TOKEN_HINTS = ['bearer', 'api[_-]?key', 'secret', 'token', 'password', 'passwd', 'private[_-]?key'];

/** Does this header value look like a credential? */
export const looksSecretHeader = (name: string, value: string): boolean => {
    if (SECRET_HEADER_RE.test(name.trim())) return value.trim().length > 0;
    const lower = name.trim().toLowerCase();
    return (
        /(?:^|[-_])(key|token|secret|auth|password)$/.test(lower) ||
        SECRET_TOKEN_HINTS.some((hint) => new RegExp(hint, 'i').test(value))
    );
};

/**
 * Redact credential material from a response body so a provider's error body
 * (which can echo the offending request) can safely enter conversation history.
 * Replaces the VALUE of key-ish patterns (`"key": "…"`, `key: …`) with a
 * placeholder — keys are left readable so the model can still see the shape.
 */
export const redactSecretsIn = (text: string): { text: string; redactions: number } => {
    let count = 0;
    const out = text.replace(
        /("(?:authorization|proxy-authorization|key|api[-_]?key|x[-_]api[-_]key|auth[-_]?token|access[-_]?token|refresh[-_]?token|secret|password|private[-_]?key|session[-_]?key)"\s*:\s*)("[^"\n]*"|[^,\n}\]]+)/gi,
        (_all, keyPart: string) => {
            count += 1;
            return `${keyPart}"🔒 redacted"`;
        },
    );
    return { text: out, redactions: count };
};

/** How much of a response body may enter context. */
export const AGENT_HTTP_MAX_RESULT_CHARS = 12_000;

/**
 * Shape one agent_http_request execution: validate args, call the transport,
 * cap + redact, and build the model-facing summary. Never throws for
 * request-level failures — a non-2xx IS the experiment's answer, so it comes
 * back as a result, not an exception.
 */
export const runAgentHttpRequest = async (
    args: Record<string, unknown>,
    transport: AgentHttpTransport,
): Promise<AgentHttpResult> => {
    const url = String(args.url ?? '').trim();
    if (!url) throw new Error('agent_http_request needs a "url".');
    const methodRaw = String(args.method ?? 'GET').trim().toUpperCase() || 'GET';
    const method = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(methodRaw)
        ? methodRaw
        : 'GET';
    const headers = (args.headers ?? {}) as Record<string, string>;
    const body = args.body != null ? String(args.body) : undefined;

    const isBareGet = method === 'GET' && Object.keys(headers).length === 0 && body === undefined;
    const raw = isBareGet
        ? await transport.get(url)
        : await transport.request({
              url,
              method,
              headers: Object.keys(headers).length > 0 ? headers : null,
              body: body ?? null,
          });

    const bodyText = raw.body ?? '';
    const { text: redacted, redactions } = redactSecretsIn(bodyText);
    const capped =
        redacted.length > AGENT_HTTP_MAX_RESULT_CHARS
            ? `${redacted.slice(0, AGENT_HTTP_MAX_RESULT_CHARS)}\n\n… [response body truncated at ${AGENT_HTTP_MAX_RESULT_CHARS} chars]`
            : redacted;

    return {
        status: raw.status,
        headers: raw.headers ?? {},
        body: bodyText,
        redactedBody: capped,
        redactions,
    };
};

/**
 * The model-facing tool result: status + method + URL, then the redacted body.
 * Kept here (not in the handler) so tests assert the exact shape.
 */
export const formatAgentHttpResult = (result: AgentHttpResult, method: string, url: string): string => {
    const head = `HTTP ${result.status} ${method} ${url}`;
    if (!result.redactedBody) return head;
    return `${head}\n\n${result.redactedBody}`;
};
