// 🔴 CONNECT'S SURFACE DEFINITION — what Connect brings to the shared engine.
//
// PURE by design (no React, no hook): the engine's surface contract is three
// values — the tools, the system prompt, and the per-turn ports — and all three
// are testable without mounting anything or reaching the desktop bridge. The
// React binding is `useConnectEngine.ts`, which does nothing but hand these to
// `useChat` and adapt the result back to the pane's shape.
//
// Everything here is transcribed from the engine it replaces
// (`useConnectChat.ts`), not redesigned. The migration is behaviour-preserving:
// the prompt parts, their order, the claim regex and the reconciliation prompt
// are the ones Connect already shipped.

import type { SurfaceTurn } from '../lib/chatSurfaces';
import type { ToolCall } from '../lib/ollama';
import { SAFETY_GUIDELINES, SYSTEM_PROMPT_SUFFIX } from '../lib/systemPrompt';
import { TRUTHFUL_REPORTING_HINT } from '../lib/kanbanTools';
import { ASK_QUESTION_HINT } from '../lib/askQuestion';
import { WEB_SEARCH_HINT, WEB_SEARCH_HINT_BACKGROUND } from '../lib/webTools';
import {
    buildServersVerifyPrompt,
    CONNECT_AGENT_PREAMBLE,
    CONNECT_TOOLS_HINT,
    connectToolDefinitions,
    createConnectToolExecutor,
    makesServerClaims,
    serializeServers,
} from '../lib/connectTools';

/** Connect's own tool NAMES, for the "is this mine?" check the engine's surface
 *  contract requires. A name that is not one of these must come back `null` so
 *  the engine reports it rather than swallowing it. */
const CONNECT_TOOL_NAMES: ReadonlySet<string> = new Set(
    connectToolDefinitions.map((def) => def.function.name),
);

// The Connect chat renders in a Kanban-width middle column — keep answers tight.
// (Moved here verbatim from useConnectChat; the wording is load-bearing for how
// the pane reads, so it is copied, not paraphrased.)
const CONCISE_INSTRUCTION =
    'You are answering inside a narrow chat pane, so keep replies short and scannable. After you change a connection with a tool, confirm what you did in a few words.';

/**
 * Connect's system message. Byte-for-byte the assembly `useConnectChat` shipped
 * — same parts, same order, same conditions — because the migration is meant to
 * be behaviour-preserving and this prompt is the agent's whole personality.
 */
export const buildConnectSystemContent = (input: {
    systemPrompt: string;
    context: string;
    toolsEnabled: boolean;
    contextPreamble: string;
    webSearch: boolean;
    webBackground: boolean;
}): string => {
    const { systemPrompt, context, toolsEnabled, contextPreamble, webSearch, webBackground } = input;
    const parts = [
        systemPrompt + SYSTEM_PROMPT_SUFFIX,
        SAFETY_GUIDELINES,
        CONNECT_AGENT_PREAMBLE,
        CONCISE_INSTRUCTION,
    ];
    if (toolsEnabled) parts.push(CONNECT_TOOLS_HINT);
    if (context) parts.push(context);
    if (toolsEnabled) parts.push(TRUTHFUL_REPORTING_HINT);
    if (webSearch) parts.push(webBackground ? WEB_SEARCH_HINT_BACKGROUND : WEB_SEARCH_HINT);
    if (toolsEnabled) parts.push(ASK_QUESTION_HINT);
    if (contextPreamble) parts.push(contextPreamble);
    return parts.filter(Boolean).join('\n\n');
};

/** Open one Connect turn: a FRESH tool executor (so its "did anything change?"
 *  flag is scoped to this turn) plus the two halves of the honesty invariant. */
export const openConnectTurn = (): SurfaceTurn => {
    const executor = createConnectToolExecutor();
    return {
        execute: async (toolName, argsJson) => {
            // Not ours → null, so the engine reports an unknown tool instead of
            // this executor's own "Error: unknown tool" string, which would look
            // to the model like a real (retryable) result.
            if (!CONNECT_TOOL_NAMES.has(toolName)) return null;
            let args: Record<string, unknown> = {};
            try {
                args = JSON.parse(argsJson || '{}') as Record<string, unknown>;
            } catch {
                // A malformed argument blob is the model's error, not a crash:
                // fall through with no args so the tool answers with its own
                // "missing argument" message.
                args = {};
            }
            const call: ToolCall = { function: { name: toolName, arguments: args } };
            return executor.execute(call);
        },
        mutated: () => executor.mutated,
        makesClaims: makesServerClaims,
        buildVerifyPrompt: (claims) => {
            const servers = serializeServers();
            // 🔴 Same guard the old engine had: only reconcile against a block
            // that actually IS the connections list. If the live state could not
            // be read there is nothing to compare the claims to, and inventing a
            // comparison would be exactly the dishonesty this pass prevents.
            if (!servers.startsWith('# MCP connections')) return null;
            return buildServersVerifyPrompt(claims, servers);
        },
        claimsFallback: 'that you changed a connection',
    };
};

