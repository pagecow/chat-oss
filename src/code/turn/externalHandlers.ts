// The four tool families that reach OUTSIDE the project: client-side web
// search/fetch, the AGENTS.md index, the user's connected MCP servers, and global
// tools published by installed .aip apps.
//
// They are grouped because they share a shape — hand the call to somebody else's
// executor, cap what comes back, annotate one line — and because they split
// cleanly on ONE question: can this tool change something out there?
//
//   web tools ..... read-only, so allowed in Plan/Ask
//   agents_index .. read-only (section-scoped AGENTS.md reads), allowed everywhere
//   MCP ........... can mutate external systems → BLOCKED in read-only
//   app tools ..... same, an installed app's global tool → BLOCKED in read-only
//
// The two read-only blocks are backstops: assembleCodeTools advertises MCP and app
// tools in Agent mode only. They matter anyway, because a read-only turn that
// mutated a Jira ticket or posted to Slack would break the one promise Plan/Ask
// makes. Unlike the file/board blocks these do NOT end the turn — nothing local
// changed, so the model can carry on with its read-only work.
//
// 🔴 Every executor here is awaited behind `withRunningTool`, which clears the
// spinner in a `finally`. Three of these branches were part of the 0.9.6
// stuck-spinner bug: they set `message.runningTool` and cleared it on the happy
// path only, so a throwing executor left a "⚙ running…" spinner painted on the
// message for the rest of the session. Never hand-roll that pair around an await.
//
// Extracted from the ~1,100-line if/else in useChat.ts.

import { capToolResult } from '../../lib/context';
import type { ToolOutcome, TurnToolContext } from './toolContext';

/** What the web and MCP executors report: the payload plus a one-line summary. */
export interface ExternalToolOutcome {
    result: string;
    note: string;
}

export interface ExternalToolContext extends TurnToolContext {
    /** Live web search/fetch through the local daemon's proxy. */
    executeWebTool(): Promise<ExternalToolOutcome>;
    /** `agents_index` / `read_agents_section` against the turn's project root. */
    executeAgentsTool(): Promise<string>;
    /** A tool from one of the user's connected MCP servers (the Connect app). */
    executeMcpTool(): Promise<ExternalToolOutcome>;
    /** A global tool published by an installed .aip app. */
    executeAppTool(): Promise<string>;
}

/**
 * Client-side web search/fetch.
 *
 * Cloud models never reach here: they get server-side search via the
 * x-chatoss-web-search header, not these tools. Read-only, so Plan/Ask may use it.
 */
export async function handleWebTool(ctx: ExternalToolContext): Promise<ToolOutcome> {
    const detail = String(ctx.args.query ?? ctx.args.url ?? '');
    const outcome = await ctx.withRunningTool(ctx.toolName, detail, () => ctx.executeWebTool());
    ctx.toolResult(capToolResult(outcome.result, ctx.toolName));
    ctx.gear(ctx.toolName, outcome.note);
    return 'next';
}

/**
 * `agents_index` / `read_agents_section` — section-scoped AGENTS.md reads, so the
 * agent learns a repo's rules without pulling the whole file into context.
 *
 * The annotation is the result's first line, clipped: these return prose, and the
 * transcript wants a hint, not the section.
 */
export async function handleAgentsTool(ctx: ExternalToolContext): Promise<ToolOutcome> {
    const result = await ctx.withRunningTool(ctx.toolName, '', () => ctx.executeAgentsTool());
    ctx.toolResult(capToolResult(result, ctx.toolName));
    ctx.gear(ctx.toolName, result.split('\n')[0]?.slice(0, 80) ?? 'done');
    return 'next';
}

/**
 * An MCP tool from a connected server.
 *
 * Hard-blocked in read-only — these can mutate external systems, mirroring the
 * mutating-code-tool backstop. The turn continues: nothing local changed.
 */
export async function handleMcpTool(ctx: ExternalToolContext): Promise<ToolOutcome> {
    if (ctx.readOnly) {
        ctx.toolResult(
            `Error: ${ctx.toolName} is an external MCP tool — not available in this read-only mode. Ask the user to switch to Agent mode.`,
        );
        return 'next';
    }
    const outcome = await ctx.withRunningTool(ctx.toolName, '', () => ctx.executeMcpTool());
    ctx.toolResult(capToolResult(outcome.result, ctx.toolName));
    ctx.gear(ctx.toolName, outcome.note);
    return 'next';
}

/** A global tool published by an installed .aip app — same rule as MCP. */
export async function handleAppTool(ctx: ExternalToolContext): Promise<ToolOutcome> {
    if (ctx.readOnly) {
        ctx.toolResult(
            `Error: ${ctx.toolName} is an installed app's tool — not available in this read-only mode. Ask the user to switch to Agent mode.`,
        );
        return 'next';
    }
    // Behind the spinner like the other three. This branch was the one of the four
    // that never set `runningTool` — so it never leaked one either, but a slow app
    // tool looked like a stalled agent. Left alone during the turn/ extraction to
    // keep that refactor behaviour-preserving; this is the follow-up.
    const result = await ctx.withRunningTool(ctx.toolName, '', () => ctx.executeAppTool());
    ctx.toolResult(capToolResult(result, ctx.toolName));
    // No detail: an app tool's result shape is the app's business, so there is
    // nothing reliable to summarise.
    ctx.gear(ctx.toolName);
    return 'next';
}
