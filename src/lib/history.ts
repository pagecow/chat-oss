// Rebuilds stored conversation history into the ChatTurn[] we send the model.
//
// THE BUG THIS EXISTS TO PREVENT. An assistant turn is displayed with
// human-readable "⚙ `tool` — result" lines appended to its content (the user's
// proof that a tool ran). Those annotation lines must NEVER be replayed back to
// the model as its own prior output: a tool-capable model shown its own
// annotations imitates them, emitting fake "⚙ add_card — Added …" TEXT instead of
// a real tool call. It then claims to have changed the board without touching it,
// and the live board snapshot contradicts the claim. That was the Kanban agent's
// "says it did it but didn't" failure (~40% of multi-turn requests).
//
// The fix has two layers, both applied here:
//   • Forward — each assistant turn that called tools records the real exchange
//     (its tool_calls + the tool results + its closing prose) as `replayTurns`,
//     which we replay verbatim. The model sees its TRUE, protocol-correct tool
//     history and is reinforced to keep calling tools.
//   • Fallback — any assistant turn without that record (saved before replayTurns
//     existed, or cut short by an error/abort) has its ⚙ annotation lines stripped
//     before replay, so an old transcript can't reseed the imitation either way.
//
// AGING (cross-turn analog of lib/toolFold.ts): a long agent conversation's
// context is dominated by STALE tool results — file dumps and command output
// from turns long past, replayed verbatim forever. Passing `age` elides bulky
// tool results in all but the most recent messages, keeping a short head as a
// hint, and replaces oversized tool_call arguments (e.g. write_file bodies) with
// a placeholder that keeps NO head (see ageToolCall). The model can always re-run
// a tool for fresh output; the prose history stays intact.

import { dataUrlToBase64 } from './images';
import { agedArgPlaceholder } from './historyPlaceholder';
import type { ChatTurn, ToolCall } from './ollama';

// The subset of a stored chat message this helper needs. Kept structural (not the
// full ChatMessage) so lib/ doesn't depend on a component type.
export interface HistoryMessage {
    role: 'user' | 'assistant';
    content: string;
    images?: string[]; // data URLs (encoded to base64 before sending)
    replayTurns?: ChatTurn[];
    // 🔇 Engine-injected wake user turns (background task finished / monitor
    // matched) and the quiet ⏳ acknowledgments that answer them are one-shot
    // plumbing — they must not be replayed into future turns' context.
    hidden?: boolean;
}

export interface AgeOptions {
    // Messages within this many trailing history entries keep their tool
    // exchanges verbatim; everything older is aged.
    keepRecentMessages?: number;
    // Only tool results at least this long are elided (small ones carry their
    // weight as context).
    minChars?: number;
    // How much of an elided result's head to keep as a hint of what it was.
    keepChars?: number;
    // Estimation-only path (the token gauges): skip base64-encoding images —
    // only their COUNT is priced, and re-encoding megabyte data URLs on every
    // streamed chunk would burn CPU for nothing. NEVER set on a real request.
    forEstimate?: boolean;
}

// Defaults shared by every engine so the gauge and the request always agree.
export const AGE_DEFAULTS: Required<Omit<AgeOptions, 'forEstimate'>> = {
    keepRecentMessages: 6,
    // Results over this many chars in OLD messages get elided to keepChars.
    // Lowered from 1200 → 600 (2026-08): a real session's "Tool results" share was
    // dominated by read_file/search results that aged out of the model's active
    // working set but were still replayed verbatim. 600 still spares a typical
    // file-path list or short error while eliding the bulky dumps aging is for.
    minChars: 600,
    keepChars: 240,
};

const ELIDE_MARKER = '[stale tool result elided to save context';
const FOLDED_MARKER = /^\[cached read:/;

const elideToolResult = (content: string, keepChars: number, toolName?: string): string =>
    `${ELIDE_MARKER} — re-run ${toolName ?? 'the tool'} if you need fresh output]\n${content.slice(0, keepChars)}…`;

// Shrink oversized string arguments inside an old tool call (write_file/edit_file
// carry whole file bodies). The call's protocol shape — name + argument keys —
// is preserved so the exchange still reads as a valid tool round.
//
// 🔴 The replacement keeps NO head of the real text (v1.28.5). It used to be
// "<first 240 chars>…[elided stale content]", and models read their own replayed
// calls as the example of how to call tools: they began ending NEW arguments the
// same way, and every tool saved exactly what it was sent — truncated files, edits,
// MEMORY.md notes, commands and Kanban cards. The placeholder now reads as a note
// about history, not as abbreviated content, and the dispatch loop refuses any call
// that ends with either form (lib/historyPlaceholder.ts, turn/historyPlaceholderGuard.ts).
//
// 🔴 NOT every long string argument is a re-fetchable blob. Some are SEMANTIC —
// task descriptors and instructions the model must be able to read back VERBATIM
// from its own history to coordinate (e.g. an orchestrator re-spawning a sub-agent
// whose earlier run failed). Eliding those destroys the very thing the model needs:
// the orchestrator saw `spawn_subagent { instructions: "<full task spec>" }` in a
// prior turn, but once that turn ages, `ageToolCall` replaced `instructions` with
// `"<head>…[elided stale content]"`. The orchestrator, reading back only that
// truncated form, then re-spawned with the elided text — and the new sub-agent
// literally received `…[elided stale content]` as its task and did no work (the
// "sub-agent sees the setup portion but not the actual task details" bug).
//
// The fix: a denylist of (toolName, argKey) pairs that are NEVER elided. These are
// instructions/descriptions, not file bodies — they're typically a few hundred to a
// few thousand chars (negligible next to the file dumps aging exists for) and there
// are only a handful per conversation. A re-run of the tool canNOT reconstruct them
// the way re-reading a file reconstructs its body, so keeping them verbatim is the
// only correct option.
const NEVER_ELIDE: ReadonlySet<string> = new Set([
    'spawn_subagent.instructions', // the task spec a sub-agent runs on
    'message_subagent.message', // a note handed to a running sub-agent
    'propose_task.description', // the self-contained task chip description
]);
const isSemanticArg = (toolName: string | undefined, key: string): boolean =>
    !!toolName && NEVER_ELIDE.has(`${toolName}.${key}`);

const ageToolCall = (call: ToolCall, keepChars: number): ToolCall => {
    const args = call.function?.arguments;
    if (!args || typeof args !== 'object') return call;
    const toolName = call.function?.name;
    let changed = false;
    const aged: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args)) {
        if (typeof value === 'string' && value.length > keepChars * 2 && !isSemanticArg(toolName, key)) {
            aged[key] = agedArgPlaceholder(value.length);
            changed = true;
        } else {
            aged[key] = value;
        }
    }
    return changed ? { ...call, function: { ...call.function, arguments: aged } } : call;
};

// 🔴 PER-MESSAGE REPLAY BUDGET (the 2.6M-token bug fix).
// Aging above operates per-MESSAGE: a message older than `keepRecentMessages`
// has ALL its replayTurns elided, a "recent" one has NONE elided. That was fine
// when a turn held a handful of tool calls, but a single agentic turn can make
// 70+ calls (the bug report: ~70 read_file/search/agentExec calls in one turn),
// each returning up to ~200k chars (MAX_AGENT_OUTPUT). All of those land in ONE
// assistant message's `replayTurns`. Because that message is the most-recent
// one, `index < ageBefore` is false, so NONE of its tool results are elided —
// the gauge and the next request replay every byte verbatim. With 70 × ~37k
// chars that's ~2.6M tokens in "Tool results", blowing the context limit even
// on a 1M-window model, and there is no mechanism to prevent it.
//
// The fix: even for a "recent" (un-aged) message, bound the TOTAL chars of tool
// results across its replayTurns. When the running total exceeds the budget,
// elide the OLDEST still-verbatim tool results first (they're the least likely
// to still be the model's active working set), preserving the newest results
// in full. This is the within-message analog of the cross-turn aging: the
// model is stateless per request, but within one replay the newest results are
// what it just acted on, while the oldest are stale exploration. The model can
// always re-run a tool for fresh output.
const REPLAY_TOOL_BUDGET_CHARS = 15_000; // ~4.3k tokens — a focused recent working set

// Age the oldest tool results within a single message's replayTurns so the
// total tool-result chars stay under the budget. Called for EVERY message with
// replayTurns, recent or not (aging above still applies on top for old ones).
const boundReplayToolResults = (turns: ChatTurn[]): ChatTurn[] => {
    // First pass: measure each tool result and find the verbatim ones.
    const measures = turns.map((turn) => {
        const content = turn.content ?? '';
        const isVerbatim =
            turn.role === 'tool' &&
            content.length >= AGE_DEFAULTS.minChars &&
            !content.startsWith(ELIDE_MARKER) &&
            !FOLDED_MARKER.test(content.trim());
        return { turn, len: content.length, isVerbatim };
    });
    const totalVerbatim = measures.reduce((sum, m) => sum + (m.isVerbatim ? m.len : 0), 0);
    if (totalVerbatim <= REPLAY_TOOL_BUDGET_CHARS) return turns;

    // Over budget: elide the OLDEST verbatim tool results until we're under.
    // Walk front-to-back, eliding verbatim tool turns until the budget holds.
    let remaining = totalVerbatim;
    return turns.map((turn, i) => {
        const m = measures[i];
        if (!m.isVerbatim) return turn;
        if (remaining <= REPLAY_TOOL_BUDGET_CHARS) return turn;
        remaining -= m.len;
        return { ...turn, content: elideToolResult(turn.content ?? '', AGE_DEFAULTS.keepChars, turn.tool_name) };
    });
};

const ageReplayTurn = (turn: ChatTurn, minChars: number, keepChars: number): ChatTurn => {
    if (turn.role === 'tool') {
        const content = turn.content ?? '';
        if (
            content.length >= minChars &&
            !content.startsWith(ELIDE_MARKER) &&
            !FOLDED_MARKER.test(content.trim())
        ) {
            return { ...turn, content: elideToolResult(content, keepChars, turn.tool_name) };
        }
        return turn;
    }
    if (turn.tool_calls?.length) {
        return { ...turn, tool_calls: turn.tool_calls.map((call) => ageToolCall(call, keepChars)) };
    }
    return turn;
};

// Drop the engine's display-only "⚙ …" annotation lines from assistant content,
// then collapse the blank lines they leave behind. Anything that isn't an
// annotation line — the model's real prose — is preserved untouched.
export const stripToolAnnotations = (content: string): string =>
    content
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('⚙'))
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

// Expand stored history into the request turns sent to the model. Assistant turns
// that recorded a real tool exchange expand into that faithful sequence; every
// other turn maps 1:1 (assistant content de-annotated, image data URLs encoded).
// With `age`, older messages' bulky tool exchanges are elided (see AGING above).
export function buildHistoryTurns(history: HistoryMessage[], age?: AgeOptions): ChatTurn[] {
    const keepRecent = age?.keepRecentMessages ?? AGE_DEFAULTS.keepRecentMessages;
    const minChars = age?.minChars ?? AGE_DEFAULTS.minChars;
    const keepChars = age?.keepChars ?? AGE_DEFAULTS.keepChars;
    const ageBefore = age ? Math.max(0, history.length - keepRecent) : 0;
    return history.flatMap((message, index) => {
        // 🔇 Hidden wake user turns and quiet ⏳ acknowledgments are one-shot
        // engine plumbing — never replayed into future turns' context.
        if (message.hidden) return [];
        if (message.role === 'assistant' && message.content.trim() === '⏳' && !(message.replayTurns?.length ?? 0)) return [];
        // A faithful tool exchange replays exactly as it really happened —
        // aged (bulky stale results elided) when it's old enough.
        if (message.role === 'assistant' && message.replayTurns?.length) {
            if (age && index < ageBefore) {
                return message.replayTurns.map((turn) => ageReplayTurn(turn, minChars, keepChars));
            }
            // 🔴 Even a "recent" message can hold dozens of tool results from one
            // long turn. Bound the total so one turn can't blow the context limit
            // (the 2.6M-token bug). The newest results stay verbatim; the oldest
            // verbatim ones are elided first.
            return boundReplayToolResults(message.replayTurns);
        }
        const content =
            message.role === 'assistant' ? stripToolAnnotations(message.content) : message.content;
        // An assistant turn that was nothing but annotations (no prose, no record)
        // carries no information once stripped — drop it rather than replay an empty
        // turn. The always-attached board snapshot already holds the true state.
        if (message.role === 'assistant' && !content) return [];
        return [
            {
                role: message.role,
                content,
                ...(message.images?.length
                    ? { images: age?.forEstimate ? message.images : message.images.map(dataUrlToBase64) }
                    : {}),
            } as ChatTurn,
        ];
    });
}

// Whether any turn in a request carries image data (i.e. the conversation has
// images in its history or the current send includes them).
export function requestHasImages(messages: ChatTurn[]): boolean {
    return messages.some((message) => message.images && message.images.length > 0);
}

// The system note appended when a text-only model is sent a conversation that
// contains images. The model can't see the pixels, so it must say so up front and
// then carry on using the surrounding text context — not refuse or hallucinate.
export const TEXT_MODEL_IMAGE_NOTICE =
    'Note: this conversation includes image attachments, but the model now in use does not support vision and cannot see them. ' +
    'Briefly tell the user that you cannot view the images, then proceed using the available text context.';

// The user-facing warning shown in a chat composer when the active model is an
// MLX build. Ollama's MLX runner can't reliably process images (a reported
// Ollama bug), but the image is still allowed in the message and sent anyway —
// Ollama may fix this in the future, so we don't hard-block vision for MLX.
export const MLX_IMAGE_WARNING =
    'MLX models may not process images according to Ollama bug reports. Non-MLX models process images.';

// Remove image data from every turn in a request so a text-only model never
// receives pixels it cannot process (which makes some Ollama runners error).
// Returns a new array; the original is untouched.
export function stripImagesFromTurns(messages: ChatTurn[]): ChatTurn[] {
    return messages.map((message) => {
        if (!message.images || message.images.length === 0) return message;
        // Drop the images field entirely (not an empty array) so it is omitted
        // from the JSON body just like a never-imaged turn.
        const { images: _images, ...rest } = message;
        void _images;
        return rest as ChatTurn;
    });
}
