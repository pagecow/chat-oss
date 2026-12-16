// Conversation compaction — the layer that makes "context length exceeded"
// unreachable in long agent conversations.
//
// The layered context architecture (each layer independent, cheapest first):
//   1. AGING (lib/history.ts): stale tool results in old turns are elided
//      deterministically at request build — no AI, no state.
//   2. COMPACTION (this file): when the estimated next request crosses
//      COMPACT_SOFT_FRACTION of the model window, a background AI call
//      summarizes the older half of the conversation into a dense, structured
//      summary persisted on the conversation (`compaction` field). Requests
//      then send [system + summary] + only the messages AFTER the compaction
//      point. Cumulative: the next compaction feeds the prior summary + the
//      newly-old messages into a fresh summary, so nothing durable is lost —
//      this is the conversation's long-term memory.
//   3. TRIMMING (lib/context.ts fitToContext): the hard backstop — drops the
//      oldest middle turns when the (correctly-counted) estimate still exceeds
//      the budget.
//
// The stored transcript is NEVER mutated — the user still sees full history.
// Compaction state rides alongside (`ConversationCompaction`) and is resolved
// against the live message list at request-build time: if its anchor message
// was edited/rewound away, the compaction is simply ignored (full replay) and
// a later background pass rebuilds it. That makes edit/regenerate safe with no
// invalidation bookkeeping.
//
// MANUAL COMPACTION ('/compact' and the token gauge's Compact button) is the
// same pass, started by the user: the engine's `compactNow` (useChat.ts) picks
// the same target, builds the same request via buildCompactionRequest and
// persists through the same compactConversation path — the only differences
// are that "nothing to compact" is decided BEFORE any model call (pickCompactionTarget)
// and that the outcome is reported. The summarization transcript below includes
// each covered turn's real TOOL CALLS AND RESULTS (from `replayTurns`), so the
// summary compresses what the tools actually returned — not just the display
// one-liners.
//
// OVERSIZE MESSAGES are exempt from the "newest messages replay verbatim" rule.
// That rule protects a normal working set, but it made compaction useless in the
// one case that needs it most: a chat whose newest message is ONE enormous paste
// (hundreds of thousands of tokens) is always inside the protected window, so it
// answered "too short for a summary" and the paste was replayed in full on every
// turn. A message at or past OVERSIZE_MESSAGE_TOKENS can be summarized (and is
// then no longer replayed) wherever it sits — see pickCompactionTarget — and it
// is given a much larger slice of the summarization request than an ordinary
// message, so the summary reflects its beginning AND its end, not just 4k chars.

import type { ChatTurn } from './ollama';
import { estimateText, estimateTurnTokens } from './context';

// Persisted on the conversation (flows through the SQLite item JSON like any
// other optional field).
export interface ConversationCompaction {
    // The structured summary of everything up to and including upToMessageId.
    summary: string;
    // Anchor: the LAST message the summary covers. Resolved by id at request
    // build; missing id (edit/rewind discarded it) → compaction ignored.
    upToMessageId: string;
    // Diagnostics: how many messages the summary covers.
    messagesCompacted: number;
    createdAt: number;
    // Which model wrote the summary.
    model?: string;
}

// Start a background compaction once the estimated next request crosses this
// fraction of the model's window.
export const COMPACT_SOFT_FRACTION = 0.6;

// The newest messages always replay verbatim — compaction never eats the
// conversation's working set.
export const KEEP_RECENT_MESSAGES = 6;

// Don't bother compacting fewer than this many new messages.
const MIN_NEW_MESSAGES = 4;

// A single message at or past this many estimated tokens is "oversize": it may be
// compacted even inside the KEEP_RECENT_MESSAGES window and even in a chat far
// shorter than MIN_NEW_MESSAGES (see the header). 200k tokens ≈ 700k characters —
// a whole codebase or log dump pasted in one go. Deliberately an absolute number
// rather than a fraction of the window: it is "this one message is too big to keep
// replaying", and it must read the same in the gauge, the notice and the tests.
export const OVERSIZE_MESSAGE_TOKENS = 200_000;

// Cap how much serialized transcript one compaction request carries (chars).
// Past it the OLDEST messages are dropped from the request with a note — the
// prior summary (chained in) usually already covers them.
const MAX_REQUEST_CHARS = 180_000;
// Cap a single serialized message inside the compaction request.
const MAX_MESSAGE_CHARS = 4_000;
// …except an OVERSIZE message, which is the whole reason for the pass: it gets
// this much (head + tail), still bounded — this is summary INPUT, not a replay —
// and never more than half of what the summarizing model's window can read
// (buildCompactionRequest). 60k chars ≈ 17k tokens: enough to carry a long
// document's opening and its ending without making the summarizer the slowest
// call in the app.
const MAX_OVERSIZE_MESSAGE_CHARS = 60_000;

// Where the summary already covers `fromIndex` messages, requests replay only
// messages[fromIndex..]. Null → no valid compaction (none stored, or its anchor
// message no longer exists after an edit/rewind) → replay everything.
export function resolveCompaction<T extends { id: string }>(
    messages: T[],
    compaction: ConversationCompaction | null | undefined,
): { fromIndex: number } | null {
    if (!compaction || !compaction.summary) return null;
    const idx = messages.findIndex((message) => message.id === compaction.upToMessageId);
    if (idx < 0) return null;
    return { fromIndex: idx + 1 };
}

// The summary as a labeled system-prompt block. It lives INSIDE the system
// message (not as a separate turn) so fitToContext's always-keep-the-head rule
// protects it — a separate turn would be the oldest "middle" message and the
// first thing trimmed.
export const compactionSummaryBlock = (summary: string): string =>
    [
        '## Earlier conversation (compacted)',
        'Older messages were summarized to fit the context window. Treat this summary as accurate conversation history and continue seamlessly from it:',
        summary,
    ].join('\n\n');

// The part of a stored message that compaction reads. Only `id` and `role` are
// required: the size fields are optional so a caller holding nothing but ids
// still type-checks (it simply never sees an oversize message).
export interface CompactionMessage {
    id: string;
    role: 'user' | 'assistant';
    content?: string;
    images?: string[];
}

// Estimated tokens a message costs when replayed: its display `content` plus its
// images. NOT `replayTurns` — a stored tool exchange can run to hundreds of
// thousands of characters, but a request replays it through boundReplayToolResults
// (lib/history.ts), so pricing the stored copy would flag every long agentic turn
// as "oversize" when its real cost is a few thousand tokens. (The one thing a
// replay does not bound is the message text itself — which is exactly the paste.)
export const estimateMessageTokens = (message: Pick<CompactionMessage, 'content' | 'images'>): number =>
    estimateTurnTokens({ content: message.content ?? '', images: message.images });

// True for a message at or past OVERSIZE_MESSAGE_TOKENS.
export const isOversizeMessage = (message: Pick<CompactionMessage, 'content' | 'images'>): boolean =>
    estimateMessageTokens(message) >= OVERSIZE_MESSAGE_TOKENS;

// The compaction point that gets the NEWEST oversize message (at or after `start`)
// out of the replay: the end of the assistant reply that answers it, or the
// message itself when it is an assistant message. Cutting on an assistant boundary
// keeps the replay after the anchor opening on a user turn, which strict
// providers require — so a trailing oversize USER message that nothing has
// answered yet has no valid cut and yields -1 (as does "no oversize message").
function oversizeAnchorIndex(messages: CompactionMessage[], start: number): number {
    let oversize = -1;
    for (let i = messages.length - 1; i >= start; i -= 1) {
        if (isOversizeMessage(messages[i])) {
            oversize = i;
            break;
        }
    }
    if (oversize < 0) return -1;
    let anchor = oversize;
    while (anchor < messages.length && messages[anchor].role !== 'assistant') anchor += 1;
    if (anchor >= messages.length) return -1;
    // Take the whole run of assistant messages (a reply plus any notice cards the
    // engine appended after it) so the replay still opens on a user turn.
    while (anchor + 1 < messages.length && messages[anchor + 1].role === 'assistant') anchor += 1;
    return anchor;
}

// Pick the next compaction point: keep the last KEEP_RECENT_MESSAGES verbatim,
// cut on an assistant-message boundary (never split a user→assistant exchange),
// and require enough NEW material past the existing compaction to be worth a
// model call. EXCEPTION: an oversize message (see OVERSIZE_MESSAGE_TOKENS) is
// compactable wherever it sits — inside the recent window, in a chat shorter than
// MIN_NEW_MESSAGES — because one message that big IS the new material. Null →
// nothing (new) to compact.
export function pickCompactionTarget(
    messages: CompactionMessage[],
    compaction: ConversationCompaction | null | undefined,
): { upToIndex: number } | null {
    const start = resolveCompaction(messages, compaction)?.fromIndex ?? 0;
    let upTo = messages.length - 1 - KEEP_RECENT_MESSAGES;
    while (upTo >= 0 && messages[upTo].role !== 'assistant') upTo -= 1;
    const regular = upTo >= 0 && upTo - start + 1 >= MIN_NEW_MESSAGES ? upTo : -1;
    const target = Math.max(regular, oversizeAnchorIndex(messages, start));
    return target >= start ? { upToIndex: target } : null;
}

const COMPACTION_SYSTEM =
    'You compress a coding-assistant conversation into a dense factual summary so the assistant can continue seamlessly with less context. ' +
    'Write ONLY the summary — no preamble, no meta-commentary. Use these markdown sections, omitting any that are empty:\n' +
    '**Goal & requests** — what the user is trying to accomplish, including changes of direction.\n' +
    '**Decisions & constraints** — choices made and rules to respect, with the reasons.\n' +
    '**Work done** — files created/modified (paths) and what changed in each; commands run and their outcomes.\n' +
    '**Current state** — where things stand right now; what is verified working vs untested.\n' +
    '**Open items** — unfinished work, known bugs, next steps.\n' +
    '**Key facts** — exact paths, names, versions, errors, URLs and other details worth keeping verbatim.\n' +
    'Be specific (real paths and names, not "a file"). Keep it under 600 words. Never invent anything not in the transcript. ' +
    'A message marked "…[middle truncated…]…" was cut for length: describe what its visible beginning and ending show, say plainly that the middle was not seen, and do not guess what it held.';

const clipMiddle = (text: string, max: number): string =>
    text.length <= max
        ? text
        : `${text.slice(0, Math.floor(max * 0.7))}\n…[middle truncated]…\n${text.slice(-Math.floor(max * 0.25))}`;

// Same head+tail cut, but the marker states how much was left out — an oversize
// message is clipped by orders of magnitude (a 700k-char paste keeps ~60k), and the
// summarizer should be able to say "a ~700k-character document" rather than
// describing the 60k it was shown as if it were everything.
const clipMiddleCounted = (text: string, max: number): string => {
    if (text.length <= max) return text;
    const head = Math.floor(max * 0.7);
    const tail = Math.floor(max * 0.25);
    return `${text.slice(0, head)}\n…[middle truncated — ${text.length - head - tail} of ${text.length} characters omitted]…\n${text.slice(-tail)}`;
};

// ── Tool calls & results in the summarization transcript ────────────────────
// The display `content` carries "⚙ tool — gist" one-liners, but a gist is not a
// result (`⚙ run_command — exit 1` doesn't say WHAT failed). `replayTurns` hold
// the real exchange — the calls the model made and the result bodies it
// received — so that IS the actual evidence a summary of "what happened" needs
// (the owner's compact card: summarize the conversation INCLUDING the tool
// results). Bounded hard: this is summary input, not a replay. Results are
// clipped head+tail, call arguments clipped, and the whole per-message digest
// capped, so a 70-call agentic turn can't blow up the request it exists to
// shrink.
const TOOL_CALL_ARG_CHARS = 300;
const TOOL_RESULT_CHARS = 1_000;
export const MAX_TOOL_EXCHANGE_CHARS = 2_500;

const stringifyToolArgs = (args: unknown): string => {
    if (args == null) return '';
    if (typeof args === 'string') return args;
    try {
        return JSON.stringify(args);
    } catch {
        return String(args);
    }
};

// One compact block per tool exchange: `- called `tool` with {args}` and
// `- `tool` returned (N chars): result…`. Null when the turn has no exchange
// (a plain prose turn) — the caller then sends its display content alone.
export function describeToolExchange(
    turns: ChatTurn[],
    maxChars: number = MAX_TOOL_EXCHANGE_CHARS,
): string | null {
    const lines: string[] = [];
    for (const turn of turns) {
        if (turn.role === 'tool') {
            const content = turn.content ?? '';
            if (!content.trim()) continue;
            lines.push(
                `- \`${turn.tool_name ?? 'tool'}\` returned (${content.length} chars): ${clipMiddle(content, TOOL_RESULT_CHARS)}`,
            );
        } else if (turn.role === 'assistant' && turn.tool_calls?.length) {
            for (const call of turn.tool_calls) {
                const args = stringifyToolArgs(call.function?.arguments);
                lines.push(
                    `- called \`${call.function?.name ?? 'tool'}\`${args ? ` with ${clipMiddle(args, TOOL_CALL_ARG_CHARS)}` : ''}`,
                );
            }
        }
    }
    if (lines.length === 0) return null;
    return clipMiddle(lines.join('\n'), maxChars);
}

// Build the request that produces the summary. The display `content` is
// deliberately used for assistant turns — its "⚙ tool — result" one-liners are
// compact evidence of what happened, ideal summarization input. (The
// replay-honesty invariant is about what the model sees as its OWN prior output
// in a live conversation; a summarization transcript quoted inside a user
// message is a different channel and the output is prose, not history.) Each
// covered turn ALSO carries its real tool exchange (describeToolExchange), so
// the summary can state what the tools actually returned instead of losing it.
export function buildCompactionRequest(
    messages: Array<{
        role: 'user' | 'assistant';
        content: string;
        images?: string[];
        replayTurns?: ChatTurn[];
    }>,
    prior: ConversationCompaction | null | undefined,
    fromIndex: number,
    upToIndex: number,
    // The summarizing model's context window (tokens). The serialized transcript
    // is capped to roughly half of it so the request itself always fits — vital
    // for small local models (a 4k-window model can't read a 180k-char dump).
    window?: number,
): ChatTurn[] {
    const maxChars = window
        ? Math.min(MAX_REQUEST_CHARS, Math.floor(window * 0.5 * 3.5))
        : MAX_REQUEST_CHARS;
    // An oversize message may take up to half of what the summarizer can read (and
    // never more than MAX_OVERSIZE_MESSAGE_CHARS) — but never LESS than an ordinary
    // message's share, so a small local model's request is unchanged.
    const oversizeCap = Math.max(MAX_MESSAGE_CHARS, Math.min(MAX_OVERSIZE_MESSAGE_CHARS, Math.floor(maxChars / 2)));
    const chunks: Array<{ text: string; oversize: boolean }> = [];
    for (let i = fromIndex; i <= upToIndex; i += 1) {
        const message = messages[i];
        const oversize = isOversizeMessage(message);
        // Only CLAIM a cut when there was one: an oversize message can be oversize on its IMAGES alone, with its
        // short text shown in full.
        const clipped = oversize && (message.content ?? '').length > oversizeCap;
        const label =
            (message.role === 'user' ? 'User' : 'Assistant') +
            (oversize
                ? ` (a very long message, about ${estimateMessageTokens(message)} tokens${clipped ? ' — only its beginning and end are shown' : ''})`
                : '');
        const body = oversize
            ? clipMiddleCounted(message.content ?? '', oversizeCap)
            : clipMiddle(message.content ?? '', MAX_MESSAGE_CHARS);
        const exchange = describeToolExchange(message.replayTurns ?? []);
        chunks.push({
            text: `### ${label}\n${body}` + (exchange ? `\n\n**Tool calls & results from this turn:**\n${exchange}` : ''),
            oversize,
        });
    }
    // Bound the request itself: drop the OLDEST chunks past the cap (the prior
    // summary usually covers them; if there is none, the loss is bounded and
    // acknowledged in the transcript header). 🔴 Never the oversize message while
    // anything else can go — it is the reason this pass exists, and it is usually
    // the OLDEST thing in the range, so a plain oldest-first drop would discard it
    // first and summarize everything except the paste.
    let total = chunks.reduce((sum, chunk) => sum + chunk.text.length, 0);
    let dropped = 0;
    while (total > maxChars && chunks.length > 1) {
        const ordinary = chunks.findIndex((chunk) => !chunk.oversize);
        const victim = ordinary >= 0 ? ordinary : 0;
        total -= chunks[victim].text.length;
        chunks.splice(victim, 1);
        dropped += 1;
    }
    const parts: string[] = [];
    if (prior?.summary) {
        parts.push(
            'An earlier portion of this conversation was already summarized. Fold this existing summary into your updated one — do not lose its facts:\n\n' +
                prior.summary,
        );
    }
    parts.push(
        `Summarize the following conversation transcript${dropped > 0 ? ` (${dropped} message${dropped === 1 ? ' was' : 's were'} omitted for length)` : ''}:\n\n${chunks.map((chunk) => chunk.text).join('\n\n')}`,
    );
    parts.push('Produce the updated summary now.');
    return [
        { role: 'system', content: COMPACTION_SYSTEM },
        { role: 'user', content: parts.join('\n\n---\n\n') },
    ];
}

// Rough size of the summary block for gauges/breakdowns.
export const estimateCompactionTokens = (
    compaction: ConversationCompaction | null | undefined,
): number => (compaction?.summary ? estimateText(compactionSummaryBlock(compaction.summary)) : 0);
