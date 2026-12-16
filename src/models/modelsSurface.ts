// 🔴 MODELS' SURFACE DEFINITION — what the "Model scout" brings to the shared
// engine. PURE (no React, no bridge), for the same reason connectSurface.ts is:
// the surface contract is the tools, the prompt and the per-turn ports, and all
// three are testable with a bare `npx tsx`.
//
// Transcribed from `useModelsChat.ts`, not redesigned. The migration is
// behaviour-preserving, so the prompt parts, their order, the claim regex and
// the reconciliation prompt are the ones Models already shipped.
//
// 🔴 MODELS HAS TWO CONTEXT BLOCKS, not one: the picker snapshot and a one-line
// catalog pointer. The engine's surface port carries a single `context` string,
// so the binding joins them in the order the old prompt used (picker, then
// catalog line) and hands them over as one block. That is exactly what the old
// `buildSystemContent` produced — `parts.push(pickerContext); parts.push(
// catalogLine)` with a blank line between — so the assembled prompt is
// unchanged. Splitting them back apart would only matter to the gauge, which
// priced the picker alone and still does (see useModelsEngine).

import type { SurfaceTurn } from '../lib/chatSurfaces';
import type { ToolCall } from '../lib/ollama';
import { SAFETY_GUIDELINES, SYSTEM_PROMPT_SUFFIX } from '../lib/systemPrompt';
import { TRUTHFUL_REPORTING_HINT } from '../lib/kanbanTools';
import { ASK_QUESTION_HINT } from '../lib/askQuestion';
import { WEB_SEARCH_HINT, WEB_SEARCH_HINT_BACKGROUND } from '../lib/webTools';
import {
    buildPickerVerifyPrompt,
    createModelsToolExecutor,
    makesPickerClaims,
    modelsToolDefinitions,
    MODELS_AGENT_PREAMBLE,
    MODELS_TOOLS_HINT,
    type ModelsToolContext,
} from '../lib/modelsTools';

/** Models' own tool names, for the "is this mine?" check. */
const MODELS_TOOL_NAMES: ReadonlySet<string> = new Set(
    modelsToolDefinitions.map((def) => def.function.name),
);

// The Models chat renders in a Kanban-width middle column — keep answers tight.
const CONCISE_INSTRUCTION =
    'You are answering inside a narrow chat pane, so keep replies short and scannable — a few sentences, or a tight list when comparing models. After you change the picker with a tool, confirm what you did in a few words.';

/** Join Models' two context blocks the way the old prompt did. Exported so the
 *  gauge and the prompt cannot drift apart about what "the context" is. */
export const joinModelsContext = (pickerContext: string, catalogLine: string): string =>
    [pickerContext, catalogLine].filter(Boolean).join('\n\n');

export const buildModelsSystemContent = (input: {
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
        MODELS_AGENT_PREAMBLE,
        CONCISE_INSTRUCTION,
    ];
    if (toolsEnabled) parts.push(MODELS_TOOLS_HINT);
    if (context) parts.push(context);
    if (toolsEnabled) parts.push(TRUTHFUL_REPORTING_HINT);
    if (webSearch) parts.push(webBackground ? WEB_SEARCH_HINT_BACKGROUND : WEB_SEARCH_HINT);
    if (toolsEnabled) parts.push(ASK_QUESTION_HINT);
    if (contextPreamble) parts.push(contextPreamble);
    return parts.filter(Boolean).join('\n\n');
};

/**
 * Open one Models turn.
 *
 * 🔴 `buildContext` is called HERE, at turn start, not captured earlier: the
 * user can save or remove picker rows in the UI between turns, and the old
 * engine deliberately read its executor inputs at turn start for exactly that
 * reason ("an in-flight turn never closes over stale picker state").
 */
export const openModelsTurn = (buildContext: () => ModelsToolContext): SurfaceTurn => {
    const executor = createModelsToolExecutor(buildContext());
    return {
        execute: async (toolName, argsJson) => {
            if (!MODELS_TOOL_NAMES.has(toolName)) return null;
            let args: Record<string, unknown> = {};
            try {
                args = JSON.parse(argsJson || '{}') as Record<string, unknown>;
            } catch {
                args = {};
            }
            const call: ToolCall = { function: { name: toolName, arguments: args } };
            // The picker executor is synchronous (it reads in-memory state and
            // calls App's handlers); the port is async, so this just wraps it.
            return executor.execute(call);
        },
        mutated: () => executor.mutated,
        makesClaims: makesPickerClaims,
        buildVerifyPrompt: (claims) => {
            // Reconcile against the picker as the EXECUTOR sees it, not a fresh
            // one: this executor holds the turn's own writes (it mirrors saves
            // locally so a multi-step turn reads them before React re-renders),
            // and a fresh one would show pre-turn state and contradict work that
            // actually happened.
            const picker = executor.execute({ function: { name: 'list_picker', arguments: {} } });
            if (!picker.startsWith('# Model picker')) return null;
            return buildPickerVerifyPrompt(claims, picker);
        },
        claimsFallback: 'that you changed the picker',
    };
};
