// Keeps a conversation from overflowing the model's context window. Ollama
// exposes no tokenizer to clients, so we estimate token counts from text length
// and trim the oldest history before sending — the system prompt and the newest
// turn are always preserved.
//
// 🔴 THE INVARIANT (learned from a real bug): every estimate here must price the
// REQUEST WE ACTUALLY SEND — the expanded replayTurns tool exchanges, the
// tool_calls argument JSON, and the advertised tool-definition schemas — never
// just the display transcript. The gauge once counted only message.content
// (short "⚙ tool — result" lines) while the request replayed full file dumps:
// it read "50k" while the provider counted ~270k and rejected the send.

import type { ChatTurn, ToolCall, ToolDefinition } from './ollama';

// Token accounting is approximate. ~4 chars/token is the usual English rule of
// thumb, but agent traffic is code, JSON and paths, which tokenize hotter —
// 3.5 leans toward over-counting so we trim a touch early rather than overflow.
const CHARS_PER_TOKEN = 3.5;
const IMAGE_TOKENS = 768;
const MESSAGE_OVERHEAD = 8;

// Providers count tokens with their OWN tokenizer, and a cloud model's enforced
// limit can sit below the window /api/show advertises. Keep headroom so an
// estimate that runs a little hot never turns into a hard "context length
// exceeded" rejection at the provider.
const SAFETY_MARGIN = 0.1;

// When /api/show can't tell us a model's window, assume Ollama's modest default.
export const DEFAULT_CONTEXT = 4096;

// Reserve part of the window for the model's reply.
const reserveFor = (window: number): number => Math.min(2048, Math.floor(window / 4));

// 🔴 HARD CAP on a single tool result's content before it enters message history
// (defense-in-depth for the 2.6M-token bug). The Code engine caps `run_command`
// output at MAX_COMMAND_OUTPUT (8k chars) and the Rust layer at MAX_AGENT_OUTPUT
// (200k chars), but read_file / search / list_dir / MCP / app tools have NO such
// cap — a single result can be tens of thousands of chars, and dozens of those
// in one turn is what blew the context limit. capToolResult() is the single choke
// point every engine should run a result through before pushing it to messages.
// Generous enough that a normal file read or search stays intact, low enough
// that no single result can dominate the context. ~12k chars ≈ 3.4k tokens.
//
// Tool-specific caps (added 2026-08 after a real session measured 396k chars of
// tool results — search alone was 55% of the context window). The general 12k
// head trim is fine for most tools, but two high-volume tools need a tighter cap
// with HEAD+TAIL trimming so neither the start nor the end of the result (the
// end is where the pass/fail/error signal and the final report live) is lost:
//   • search (4k) — a search dump is almost all file:line: text in the middle;
//     the head is the first matches, the tail is the deepest hits, and the middle
//     is repetitive noise.
//   • check_subagent (6k) — the sub-agent's final report is at the END; a head-only
//     trim would drop exactly the conclusion the orchestrator is checking for.
// Every other tool keeps the 12k head trim (a single result rarely dominates).
//
// 🔴 get_board (200k) is the exception to the 12k rule — a real session showed the
// orchestrator planning against a HEAD-TRIMMED board: the board JSON was ~30k+
// chars and capToolResult raw-cut it at 12k mid-column, so the orchestrator never
// saw most of the board (the tool result caps exist to protect the context window,
// but a board is the orchestrator's PRIMARY planning input — a truncated board is
// misleading and makes it plan against a ghost of the real state). Boards up to
// 200k pass through WHOLE; larger ones get a HEAD+TAIL trim (first 190k, last
// 10k) so both the board start and the final column survive, and get_board itself
// offers column_id/card_id slice args + a compact form for boards over 200k.
export const MAX_TOOL_RESULT_CHARS = 12_000;
export const GET_BOARD_RESULT_CAP = 200_000;
const SEARCH_RESULT_CAP = 4_000; // search: 4k head+tail (head ~1.5k, tail ~2.5k)
const CHECK_SUBAGENT_RESULT_CAP = 6_000; // check_subagent: 6k head+tail (head ~2k, tail ~4k)

/**
 * HEAD+TAIL trim: keep the first `head` and last `tail` chars, eliding the middle
 * with a clear marker showing how many chars were dropped. Used for tools whose
 * result is most valuable at both ends (search matches, a sub-agent's final
 * report), where a plain head trim would lose the tail.
 *
 * Idempotent: content already carrying this trim's `…[elided …` marker passes
 * through untouched, so a second capToolResult pass is a no-op (the head+tail
 * window plus the marker can sit just over `cap`, which would otherwise re-trim
 * and double-elide).
 */
const ELIDED_MARKER = '…[elided ';
const trimHeadTail = (content: string, cap: number, head: number, tail: number, toolName?: string): string => {
    if (content.length <= cap) return content;
    if (content.includes(ELIDED_MARKER)) return content;
    const headPart = content.slice(0, head);
    const tailPart = content.slice(content.length - tail);
    const elided = content.length - head - tail;
    return `${headPart}\n\n…[elided ${elided} chars${toolName ? ` by ${toolName}` : ''} — use a narrower range or query to see more]…\n\n${tailPart}`;
};

/**
 * Truncate a tool result string before it enters message history. Tool-aware:
 * `search` → 4k head+tail (head ~1.5k, tail ~2.5k), `check_subagent` → 6k
 * head+tail (head ~2k, tail ~4k — the final report is at the end), `get_board` →
 * 200k head+tail (head ~190k, tail ~10k — a board is the orchestrator's primary
 * planning input and must not be raw-cut mid-column), every other tool → the
 * 12k head trim. Never throws, idempotent (already-trimmed content stays under
 * the cap and passes through).
 */
export const capToolResult = (content: string, toolName?: string): string => {
    if (toolName === 'search') return trimHeadTail(content, SEARCH_RESULT_CAP, 1_500, 2_500, toolName);
    if (toolName === 'check_subagent') return trimHeadTail(content, CHECK_SUBAGENT_RESULT_CAP, 2_000, 4_000, toolName);
    if (toolName === 'get_board') return trimHeadTail(content, GET_BOARD_RESULT_CAP, 190_000, 10_000, toolName);
    if (content.length <= MAX_TOOL_RESULT_CHARS) return content;
    const kept = content.slice(0, MAX_TOOL_RESULT_CHARS);
    return `${kept}\n\n… [output truncated at ${MAX_TOOL_RESULT_CHARS} chars${toolName ? ` by ${toolName}` : ''} — use a narrower range or query to see more]`;
};

// The context window we'll request: the model's own reported maximum, used as-is.
// Ollama allocates a KV cache this large, so higher-context models cost more
// memory — we honor the model's full window regardless. Falls back to a modest
// default only when the model's limit can't be determined.
export const contextWindow = (modelContext: number | null): number =>
    modelContext && modelContext > 0 ? modelContext : DEFAULT_CONTEXT;

export const estimateText = (text: string | undefined | null): number =>
    Math.ceil((text?.length ?? 0) / CHARS_PER_TOKEN);

// Serialized size of the tool calls an assistant turn made — write_file calls
// carry entire file bodies in their arguments, so skipping these was one of the
// big gauge undercounts.
const estimateToolCallTokens = (calls: ToolCall[] | undefined): number =>
    !calls || calls.length === 0
        ? 0
        : calls.reduce((sum, call) => {
              try {
                  return sum + estimateText(JSON.stringify(call));
              } catch {
                  return sum + MESSAGE_OVERHEAD;
              }
          }, 0);

export const estimateTurnTokens = (
    turn: Pick<ChatTurn, 'content' | 'images' | 'tool_calls'>,
): number =>
    estimateText(turn.content) +
    (turn.images?.length ?? 0) * IMAGE_TOKENS +
    estimateToolCallTokens(turn.tool_calls) +
    MESSAGE_OVERHEAD;

// Estimated tokens for a whole list of turns (system prompt + history + draft).
export const estimateConversationTokens = (
    turns: Array<Pick<ChatTurn, 'content' | 'images' | 'tool_calls'>>,
): number => turns.reduce((sum, turn) => sum + estimateTurnTokens(turn), 0);

// The advertised tool-definition schemas ride on every request but were never
// counted — a Code turn advertises ~20 tools (several KB of JSON). The provider
// bills them as prompt tokens, so the gauge and the trimmer must too.
export const estimateToolDefTokens = (tools: ToolDefinition[] | undefined): number =>
    !tools || tools.length === 0
        ? 0
        : estimateText(JSON.stringify(tools)) + tools.length * MESSAGE_OVERHEAD;

// The prompt budget for one request: the window minus the provider-tokenizer
// safety margin, the advertised tool schemas, and the reply reserve. Exported so
// pre-send checks (e.g. "compact before sending?") use the EXACT trimming line.
export const requestBudget = (window: number, toolTokens = 0): number =>
    Math.max(1024, Math.floor(window * (1 - SAFETY_MARGIN)) - toolTokens - reserveFor(window));

// One inference round: the trimmed prompt we sent plus whatever the model streamed back
// (answer + reasoning). Used when Ollama doesn't return prompt_eval_count/eval_count.
export function estimateRoundTokens(
    promptMessages: Array<Pick<ChatTurn, 'content' | 'images' | 'tool_calls'>>,
    completionText: string,
    thinkingText = '',
): number {
    return (
        estimateConversationTokens(promptMessages) +
        estimateTurnTokens({ content: completionText }) +
        estimateTurnTokens({ content: thinkingText })
    );
}

// One labeled slice of the next request, for the clickable gauge breakdown
// (system prompt / project context / tools / messages / tool results / …).
export interface ContextCategory {
    key: string;
    label: string;
    tokens: number;
}

// Split a set of already-built history turns into "messages" (user + assistant
// prose + images) vs "tool results" (tool-role turns + tool_calls JSON) for the
// breakdown popover. Shared by all three engines' gauges.
export function splitHistoryTokens(turns: ChatTurn[]): { messages: number; toolResults: number } {
    let messages = 0;
    let toolResults = 0;
    for (const turn of turns) {
        if (turn.role === 'tool') {
            toolResults += estimateTurnTokens(turn);
        } else {
            const callTokens = estimateToolCallTokens(turn.tool_calls);
            toolResults += callTokens;
            messages += estimateTurnTokens(turn) - callTokens;
        }
    }
    return { messages, toolResults };
}

// Compact token display — k/m/b with at most one decimal, no written-out zeros:
// 2501 → "2.5k", 262144 → "262.1k", 1_000_000 → "1m", 2_400_000_000 → "2.4b".
// Used by every composer footer gauge and the live turn metrics.
export function formatTokenCount(tokens: number): string {
    const format = (value: number, suffix: string): string => {
        const rounded = Math.round(value * 10) / 10;
        return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}${suffix}`;
    };
    // Tier thresholds sit at the point where rounding would print "1000k"/"1000m".
    if (tokens >= 999_950_000) return format(tokens / 1_000_000_000, 'b');
    if (tokens >= 999_950) return format(tokens / 1_000_000, 'm');
    if (tokens >= 1_000) return format(tokens / 1_000, 'k');
    return Math.round(tokens).toString();
}

export interface FitResult {
    messages: ChatTurn[];
    // The context window to request from Ollama (its model limit, capped).
    numCtx: number;
    // How many history messages were dropped to make it fit.
    dropped: number;
    // Estimated token count of the messages we're sending.
    promptTokens: number;
}

// Trim a fully-built message list so its estimated tokens fit the model window
// (minus the safety margin, the advertised tool schemas, and a reply reserve).
// A leading system message and the final message — the turn being sent — are
// always kept; the oldest middle messages drop first.
export function fitToContext(
    messages: ChatTurn[],
    modelContext: number | null,
    opts: { toolTokens?: number } = {},
): FitResult {
    const window = contextWindow(modelContext);
    const budget = requestBudget(window, opts.toolTokens ?? 0);

    if (messages.length === 0) return { messages, numCtx: window, dropped: 0, promptTokens: 0 };

    const hasSystem = messages[0].role === 'system';
    const head = hasSystem ? [messages[0]] : [];
    const body = hasSystem ? messages.slice(1) : messages.slice();
    const tail = body.length > 0 ? [body[body.length - 1]] : [];
    const middle = body.slice(0, Math.max(0, body.length - 1));

    // The system prompt and current turn are non-negotiable; everything else
    // competes for the remaining budget, newest first.
    let total = [...head, ...tail].reduce((sum, turn) => sum + estimateTurnTokens(turn), 0);
    const kept: ChatTurn[] = [];
    for (let i = middle.length - 1; i >= 0; i -= 1) {
        const cost = estimateTurnTokens(middle[i]);
        if (total + cost > budget) break;
        total += cost;
        kept.unshift(middle[i]);
    }

    return {
        messages: [...head, ...kept, ...tail],
        numCtx: window,
        dropped: middle.length - kept.length,
        promptTokens: total,
    };
}
