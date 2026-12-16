// agent_http_request — the Code agent's raw HTTP tool, behind the approval gate.
//
// THE GATE. The policy mirrors the shell's agent-mode tier: a plain GET runs
// unasked (it is exactly what a GET-only web_fetch would do), while anything
// with a method/body/headers (a POST against a live API — the experiment that
// found the "Server tool request failed" root cause) pauses with the SAME
// approval card run_command uses, so the user sees the URL/method before it
// fires. A sub-agent (nobody to approve) auto-DENIES non-GET requests, exactly
// like the shell denies non-allowlisted commands — a parked 'awaiting' state
// would hang its orchestrator.
//
// GETs are also permitted in read-only Plan/Ask (a read is a read), while
// mutating HTTP is blocked there with the standard read-only refusal.
//
// SAFETY. Secrets in the RESPONSE body are redacted in lib/agentHttp before the
// result is recorded (see redactSecretsIn) so a credential never enters history
// or a cloud model's context; the SSRF guard is the Rust agent_http_request
// command (public IPs only, pinned connection, no redirects). The tool is built
// into the Code engine only — .aip apps cannot reach this bridge.

import { formatAgentHttpResult, runAgentHttpRequest, type AgentHttpTransport } from '../../lib/agentHttp';
import { isReadOnlyMode, type CodeMode } from '../codeEngineTypes';
import type { ToolOutcome, TurnToolContext } from './toolContext';

export interface HttpToolContext extends TurnToolContext {
    /** The real transport (Tauri bridge) — injected so tests can stub it. */
    httpTransport: AgentHttpTransport;
    /** The conversation's CURRENT mode, not the turn's (mirrors shellHandler). */
    currentMode(): CodeMode;
}

/** Which request class a call is, per the gate above. */
const isPlainGet = (method: string, headers: Record<string, unknown>, body: unknown): boolean =>
    method === 'GET' && Object.keys(headers ?? {}).length === 0 && body == null;

/** The approval card question for a mutating (non-GET) request. */
const approvalPrompt = (method: string, url: string): string =>
    `Send an HTTP ${method} request to ${url}? (This posts to a live service on your behalf.)`;

/**
 * `agent_http_request` — issue an arbitrary HTTP request and read the real
 * response. GET runs unasked in every mode; anything else needs approval in
 * Agent/Auto (and is auto-denied for sub-agents / read-only).
 */
export async function handleAgentHttpRequest(ctx: HttpToolContext): Promise<ToolOutcome> {
    const url = String(ctx.args.url ?? '').trim();
    if (!url) {
        ctx.toolResult('Error: agent_http_request needs a "url".');
        return 'next';
    }
    const method = String(ctx.args.method ?? 'GET').trim().toUpperCase() || 'GET';
    const headers = (ctx.args.headers ?? {}) as Record<string, unknown>;
    const body = ctx.args.body != null ? String(ctx.args.body) : undefined;

    // The gate: plain GETs are reads; everything else is a live mutation.
    const plainGet = isPlainGet(method, headers, body);
    if (ctx.readOnly && !plainGet) {
        ctx.toolResult(
            `Error: agent_http_request ${method} is blocked in this read-only mode (only GET is allowed). Switch to Agent mode to send it.`,
        );
        return 'next';
    }
    if (!plainGet) {
        if (ctx.isSubagent()) {
            ctx.toolResult(
                `Error: running as an autonomous sub-agent — an HTTP ${method} has nobody to approve it, so it is not allowed. Use a GET instead, or report the request back to the orchestrator.`,
            );
            return 'next';
        }
        // 🔴 The mode is re-read live, like shellHandler: a user who switched
        // Agent → Auto while a card is up has the NEXT request judged by Auto.
        const mode = ctx.currentMode();
        // 🔴 Every FULL-TOOLS mode goes through the approval card — listed by
        // exclusion (not by enumerating names) so a new full-tools mode can't
        // silently fall through to the read-only refusal below. Agent, Auto,
        // Orchestrate and Launch all land here; only Plan/Ask do not.
        if (!isReadOnlyMode(mode)) {
            ctx.patch({ pendingCommand: `HTTP ${method} ${url}`, pendingCommandRisk: 'live HTTP request' });
            const answer = await ctx.askUser(approvalPrompt(method, url), ['Approve', 'Deny']);
            ctx.patch({
                pendingQuestion: undefined,
                questionOptions: undefined,
                pendingCommand: undefined,
                pendingCommandRisk: undefined,
            });
            ctx.setRunning();
            if (answer === null || !/^(approve|yes|allow|ok|run)/i.test(answer.trim())) {
                ctx.gear('agent_http_request', `declined by user`);
                ctx.toolResult('The user declined to send this request. Do not retry it; continue or ask what to do instead.');
                return 'next';
            }
        }
    }

    try {
        const result = await ctx.withRunningTool('agent_http_request', url, () =>
            runAgentHttpRequest(ctx.args, ctx.httpTransport),
        );
        ctx.toolResult(formatAgentHttpResult(result, method, url));
        const redactNote =
            result.redactions > 0 ? ` · 🔒 ${result.redactions} secret${result.redactions === 1 ? '' : 's'} redacted` : '';
        ctx.gear('agent_http_request', `HTTP ${result.status}${redactNote}`, url);
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        ctx.toolResult(`Error: the request failed to send: ${message}`);
        ctx.gear('agent_http_request', 'failed', url);
    }
    return 'next';
}
