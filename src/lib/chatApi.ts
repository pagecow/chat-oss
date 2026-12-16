// The Global AI Chat API — a stable, globally callable surface that .aip apps
// use to invoke the ChatOSS chat/tool-call/agent engine.
//
// chatApi.runTurn({ messages, model?, tools?, onToken, onToolCall, signal })
//   → streaming result
//
// Wraps the existing streaming logic in lib/ollama.ts (streamChat) and the tool
// loop pattern in useKanbanChat/useConnectChat, but exposed as a clean public
// surface NOT coupled to any specific app's engine. Advertises Global Tools
// Store tools automatically (merged with any app-scoped tools the caller
// passes). Exposed via the bridge as window.chatoss.chat.runTurn.
//
// This is what makes a third-party app able to "use the ChatOSS chat/agent
// feature" without reimplementing streaming or tool dispatch.
//
// See docs/architecture.md §2.3.

import { streamChat, type ChatTurn, type ThinkLevel, type ToolCall, type ToolDefinition } from './ollama';
import { getGlobalTools } from './globalToolsStore';
import { executeWebTool, webToolDefinitions, WEB_TOOL_NAMES, WEB_SEARCH_HINT_BACKGROUND, isWebSearchAvailable } from './webTools';
import { capToolResult, fitToContext, estimateToolDefTokens } from './context';
import { resolveModelContextLength } from './modelContext';

// The app shell owns model discovery and account gating. It publishes a small,
// secret-free snapshot here so sandboxed .aip apps can render their own model
// picker without learning API keys, account tokens, or provider configuration.
export interface AppChatModel {
    /** Opaque id to pass back as runTurn({ model }). */
    id: string;
    /** Human-readable model name. */
    name: string;
    /** Where the model runs. */
    source: 'local' | 'cloud' | 'custom';
    /** Capabilities authors may use for badges or feature gating. */
    capabilities: string[];
    /** Known context window in tokens, or null when unknown. */
    contextLength: number | null;
    /** True when ChatOSS currently allows this model to run. */
    available: boolean;
    /** Human-readable reason when available is false. */
    unavailableReason?: string;
    /** Reasoning/effort support for this model, so an app picker can show an
     *  effort selector only for models that accept one.
     *  - `false` (or absent) → the model has no effort control (don't show a selector).
     *  - `true` → effort is supported (use runTurn's `effort` to pick a level).
     *  - a `string[]` of levels → the exact effort levels the model accepts
     *    (e.g. `['low','medium','high']` for gpt-oss, which can't disable thinking;
     *    `['low','medium','high','max']` for most thinking models). Pass one of
     *    these to runTurn's `effort`. */
    effort?: boolean | string[];
}

// ── Types ────────────────────────────────────────────────────────────────────

export interface RunTurnOptions {
    /** The conversation messages (system/user/assistant/tool turns). */
    messages: ChatTurn[];
    /** Model name. If absent, the caller should pass the ChatOSS default model. */
    model?: string;
    /** App-scoped tool definitions (merged with global tools for this call only). */
    tools?: ToolDefinition[];
    /** Called for each streamed content token. */
    onToken?: (content: string) => void;
    /** Called for each chunk of reasoning/thinking tokens (if the model supports it). */
    onThinking?: (thinking: string) => void;
    /** Called when the model invokes a tool. The caller returns the tool result string. */
    onToolCall?: (call: ToolCall) => Promise<string>;
    /** AbortSignal to cancel the turn. */
    signal?: AbortSignal;
    /** Whether to enable reasoning/thinking (if the model supports it). Default: undefined. */
    think?: boolean;
    /** Reasoning effort level (low/medium/high/max) — forwarded to streamChat alongside think. */
    thinkLevel?: ThinkLevel;
    /** Reasoning effort level for this turn, as the public .aip API exposes it.
     *  Maps onto the same mechanism the Code app's own orchestrator uses
     *  (streamChat's `think`, which accepts a `ThinkLevel`). When provided, this
     *  takes precedence over the `think` boolean; when omitted, the existing
     *  `think`/`thinkLevel` behavior is unchanged. App pickers should consult
     *  `listModels()`'s per-model `effort` field to know which levels apply. */
    effort?: 'low' | 'medium' | 'high' | 'max';
    /** Live tool-execution progress. Fired when a tool starts and again when it
     *  finishes (and, when the underlying handler is awaitable, while it runs),
     *  so an app chat can show status like "creating worktree… running codex…".
     *  `status` is one of `'start'` | `'progress'` | `'done'` | `'error'`;
     *  `message` is a short human-readable detail when available. */
    onToolProgress?: (info: { toolName: string; status: 'start' | 'progress' | 'done' | 'error'; message?: string }) => void;
    /** Merge the Global Tools Store's tools into this call (default true).
     *  The bridge passes false for external apps: their chats see ONLY the
     *  tools they pass — they can't silently invoke MCP or built-in tools. */
    advertiseGlobalTools?: boolean;
    /** Advertise the web_search/web_fetch tools and dispatch them
     *  automatically (the caller's onToolCall is NOT invoked for them).
     *  Only honored when web search is actually available (a signed-in Ollama
     *  account or a paid ChatOSS plan — see isWebSearchAvailable). The bridge
     *  sets this from the app's declared `webSearch` capability. */
    webSearch?: boolean;
}

export interface RunTurnResult {
    /** The full assistant content. */
    content: string;
    /** The full reasoning/thinking trace (if any). */
    thinking: string;
    /** The tool calls the model made (in order). */
    toolCalls: ToolCall[];
    /** Token usage from the final chunk (if reported). */
    usage?: { promptTokens: number; completionTokens: number };
    /** True if the turn was aborted. */
    aborted: boolean;
}

// ── The tool loop ────────────────────────────────────────────────────────────
//
// 🔴 There is NO round cap. A .aip app's agent may call tools as many times as
// the work needs — the same unbounded shape the Code engine uses
// (`for (let round = 0; ; round += 1)` in useChat.ts). The old
// MAX_TOOL_ROUNDS = 8 silently truncated real work: the loop simply fell out of
// the `for` and returned, so an app got a normal-looking result with the task
// half-done and NO way to tell "the model finished" from "we hit the cap
// mid-workflow" — two situations that demand opposite responses. Orchestrator-
// style apps blew past 8 as a matter of course (a 4-agent orchestration is 16+
// calls), so the cap fired on the normal case, not the pathological one. Note
// the other engines (Kanban/Models/Connect) still cap at 8, but they at least
// SAY so in the transcript; this path said nothing at all.
//
// What still bounds a turn, so "unbounded" is not "unstoppable":
//   • the model itself — the loop breaks as soon as a round returns no tool
//     calls (the normal exit, below);
//   • the caller's AbortSignal — `signal.aborted` ends the turn and sets
//     `aborted` on the result, which is how a user's Stop reaches this loop;
//   • context growth — every result goes through capToolResult, and each round
//     is re-fitted with fitToContext, so rounds do not grow the request without
//     limit.

/**
 * Run one chat turn (possibly multiple tool rounds). Streams tokens via
 * onToken, dispatches tool calls via onToolCall, and returns the final result.
 *
 * Global Tools Store tools are advertised automatically alongside any
 * app-scoped tools the caller passes.
 */
export const runTurn = async (options: RunTurnOptions): Promise<RunTurnResult> => {
    const {
        messages,
        model = getDefaultModel(),
        tools: appScopedTools,
        onToken,
        onThinking,
        onToolCall,
        onToolProgress,
        signal,
        think,
        thinkLevel,
        effort,
        advertiseGlobalTools = true,
        webSearch = false,
    } = options;

    // Reasoning effort: the public `effort` param is the app-facing knob; it
    // maps onto the SAME mechanism the Code app's own orchestrator uses —
    // streamChat's `think`, which accepts a boolean OR a ThinkLevel
    // ('low'|'medium'|'high'|'max'). When `effort` is provided it takes
    // precedence; otherwise the existing `thinkLevel`/`think` fallback applies
    // (so every existing runTurn caller is unchanged).
    const resolvedThink: boolean | ThinkLevel | undefined =
        effort ?? thinkLevel ?? think;

    // Web tools are only real when web search is actually available (signed-in
    // Ollama account or paid plan). Honor the caller's request only then.
    const webOn = webSearch && isWebSearchAvailable();

    // Merge global tools with app-scoped tools for this call. Web tools sit
    // alongside them when enabled — the model sees one flat tool list.
    const globalTools = advertiseGlobalTools ? getGlobalTools() : [];
    const tools: ToolDefinition[] = [...globalTools, ...(appScopedTools ?? []), ...(webOn ? webToolDefinitions : [])];
    const hasToolHandler = typeof onToolCall === 'function';

    let content = '';
    let thinking = '';
    const allToolCalls: ToolCall[] = [];
    let usage: { promptTokens: number; completionTokens: number } | undefined;
    let aborted = false;

    const workingMessages: ChatTurn[] = webOn
        ? // Prepend the conservative-use hint so app agents search only when they
          // genuinely need current info (mirrors the built-in engines' background hint).
          [{ role: 'system' as const, content: WEB_SEARCH_HINT_BACKGROUND }, ...messages]
        : [...messages];

    // 🔴 Context-window trimming + per-result caps (the 2.6M-token bug fix).
    // chatApi.runTurn is used by the Create engine AND by external .aip apps via
    // the bridge. Unlike the Code engine, it had NO fitToContext and NO per-result
    // cap — every tool result was appended verbatim and the full untrimmed
    // workingMessages was re-streamed every round. A Create turn that reads many
    // files (or an app that calls read-heavy tools) could blow the context limit
    // with no mechanism to prevent it. Resolve the model window once, price the
    // advertised tool schemas, and trim each round's request to fit.
    const modelContext = await resolveModelContextLength(model).catch(() => null);
    const toolDefTokens = estimateToolDefTokens(tools);

    for (let round = 0; ; round += 1) {
        let roundContent = '';
        let roundToolCalls: ToolCall[] = [];

        // Trim the working messages to the model's window before streaming. The
        // system prompt + newest turn are always kept; the oldest middle messages
        // drop first. Without this, a long tool-loop turn eventually exceeds the
        // window and the provider rejects the send.
        const fitted = fitToContext(workingMessages, modelContext, { toolTokens: toolDefTokens });

        try {
            const stream = streamChat(
                {
                    model,
                    messages: fitted.messages,
                    think: resolvedThink,
                    tools: tools.length > 0 ? tools : undefined,
                    keepAlive: '30m',
                    appTag: 'chat',
                    numCtx: fitted.numCtx,
                },
                signal,
            );

            for await (const chunk of stream) {
                if (chunk.thinking) {
                    thinking += chunk.thinking;
                    onThinking?.(chunk.thinking);
                }
                if (chunk.content) {
                    content += chunk.content;
                    roundContent += chunk.content;
                    onToken?.(chunk.content);
                }
                if (chunk.toolCalls?.length) {
                    roundToolCalls.push(...chunk.toolCalls);
                }
                if (chunk.usage) {
                    usage = chunk.usage;
                }
                if (chunk.done) {
                    // Stream complete for this round.
                }
            }
        } catch (err) {
            // If aborted, surface gracefully.
            if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
                aborted = true;
                break;
            }
            // Re-throw other errors (StreamInterruptedError, etc.) — the caller
            // can retry. Include accumulated content for resilience.
            throw err;
        }

        // No tool calls this round → the turn is done. (Web tools are dispatched
        // by us, so a turn can proceed without an app onToolCall handler.)
        const hasWebCalls = webOn && roundToolCalls.some((call) => WEB_TOOL_NAMES.has(call.function?.name ?? ''));
        if (roundToolCalls.length === 0 || (!hasToolHandler && !hasWebCalls)) {
            if (roundToolCalls.length > 0) {
                allToolCalls.push(...roundToolCalls);
            }
            break;
        }

        // Record the tool calls and append the assistant turn to the working messages.
        allToolCalls.push(...roundToolCalls);
        workingMessages.push({
            role: 'assistant',
            content: roundContent,
            tool_calls: roundToolCalls,
        });

        // Dispatch each tool call and append the result. Web tools are answered
        // by the OS (executeWebTool); everything else goes to the app's handler.
        // 🔴 Every result is capped (capToolResult) so no single tool dump can
        // dominate the context — the Create engine and external apps had no cap
        // at all before this (the 2.6M-token bug).
        // onToolProgress fires at tool start + finish (done/error) so an app
        // chat can show live status like "creating worktree… running codex…".
        // When a round batches several tool calls, a 'progress' event before
        // each carries the batch position ("tool 2 of 3") — the only interim
        // signal available, since a single tool's await is opaque (the handler
        // returns a Promise; there's no granular progress inside it).
        for (let i = 0; i < roundToolCalls.length; i += 1) {
            const call = roundToolCalls[i];
            const toolName = call.function?.name ?? '';
            if (roundToolCalls.length > 1) {
                onToolProgress?.({ toolName, status: 'progress', message: `tool ${i + 1} of ${roundToolCalls.length}` });
            }
            if (webOn && WEB_TOOL_NAMES.has(toolName)) {
                onToolProgress?.({ toolName, status: 'start', message: toolName });
                try {
                    const outcome = await executeWebTool(call, signal);
                    workingMessages.push({ role: 'tool', content: capToolResult(outcome.result, toolName), tool_name: toolName });
                    onToolProgress?.({ toolName, status: 'done' });
                } catch (err) {
                    if ((err as Error).name === 'AbortError') throw err;
                    const errMsg = err instanceof Error ? err.message : String(err);
                    workingMessages.push({ role: 'tool', content: `Error: ${errMsg}`, tool_name: toolName });
                    onToolProgress?.({ toolName, status: 'error', message: errMsg });
                }
                continue;
            }
            if (!hasToolHandler) {
                onToolProgress?.({ toolName, status: 'start', message: toolName });
                workingMessages.push({
                    role: 'tool',
                    content: `Error: no tool handler is registered for "${toolName}".`,
                    tool_name: toolName,
                });
                onToolProgress?.({ toolName, status: 'error', message: 'no tool handler is registered' });
                continue;
            }
            onToolProgress?.({ toolName, status: 'start', message: toolName });
            try {
                const result = await onToolCall!(call);
                workingMessages.push({
                    role: 'tool',
                    content: capToolResult(result, toolName),
                    tool_name: call.function.name,
                });
                onToolProgress?.({ toolName, status: 'done' });
            } catch (err) {
                const errMsg = err instanceof Error ? err.message : String(err);
                workingMessages.push({
                    role: 'tool',
                    content: `Error: ${errMsg}`,
                    tool_name: call.function.name,
                });
                onToolProgress?.({ toolName, status: 'error', message: errMsg });
            }
        }

        // Loop continues: re-stream with the tool results appended.
    }

    return { content, thinking, toolCalls: allToolCalls, usage, aborted };
};

// ── Model discovery + default resolution ────────────────────────────────────
// App.tsx keeps these module-level mirrors current. The bridge can then expose
// model discovery to an isolated iframe without coupling the runtime to React.

let defaultModel = '';
let appChatModels: AppChatModel[] = [];

export const setDefaultChatModel = (model: string): void => {
    defaultModel = model;
};

export const getDefaultModel = (): string => defaultModel;

export const setAppChatModels = (models: AppChatModel[]): void => {
    // Defensive copies ensure an app can never mutate the shell's snapshot by
    // retaining a structured-cloned result (or a built-in caller's reference).
    appChatModels = models.map((model) => ({
        ...model,
        capabilities: [...model.capabilities],
        ...(Array.isArray(model.effort) ? { effort: [...model.effort] } : {}),
    }));
};

/** List the same model choices ChatOSS exposes in its own picker. */
export const listAppChatModels = (): AppChatModel[] =>
    appChatModels.map((model) => ({
        ...model,
        capabilities: [...model.capabilities],
        ...(Array.isArray(model.effort) ? { effort: [...model.effort] } : {}),
    }));