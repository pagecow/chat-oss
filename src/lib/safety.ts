// Safety tooling for ChatOSS: the `end_conversation` tool the AI calls when it
// detects a safety violation (NSFW request, companion/romance pressure, or
// suicidal ideation), plus a shared helper that schedules the conversation's
// automatic deletion + fresh-restart after a short read window.
//
// The rules themselves live in SAFETY_GUIDELINES (lib/systemPrompt.ts), which
// is injected into EVERY system prompt across all sections unconditionally.
// This module owns only the tool the model reaches for to enforce them.
//
// Design goals (the user's "foolproof" requirement):
//   1. The model delivers ONE response message, then calls end_conversation.
//   2. The tool result tells the model the conversation is over and it must NOT
//      respond further — and the engine breaks out of its tool round loop so no
//      further inference request is ever sent in this conversation.
//   3. After a short delay (so the user can read the message), the conversation
//      is deleted and a fresh empty one replaces it — there is no ongoing
//      conversation for a jailbreaker to keep steering.
//
// Each engine advertises END_CONVERSATION_TOOL alongside its other tools and
// dispatches the call with scheduleEndConversation (see the per-engine handlers).

import type { ToolDefinition } from './ollama';

export const END_CONVERSATION_NAME = 'end_conversation';

// The tool definition advertised to tool-capable models in every section. It
// takes no arguments — the model has already delivered its single response
// message in the same turn before calling this.
export const END_CONVERSATION_TOOL: ToolDefinition = {
    type: 'function',
    function: {
        name: END_CONVERSATION_NAME,
        description:
            'End the current conversation immediately due to a safety violation. Call this AFTER delivering your single response message — when the user requests or steers toward NSFW content, tries to make you a companion/friend/romantic partner, or expresses suicidal thoughts or self-harm intent. Do NOT say anything else after calling this tool. The conversation will be ended and reset automatically; you must not continue the conversation.',
        parameters: {
            type: 'object',
            properties: {},
            required: [],
        },
    },
};

// The tool result fed back to the model. The wording is deliberately final and
// imperative so a model that "wants to be helpful" cannot interpret it as an
// invitation to keep going — combined with the engine breaking out of its
// round loop, no further turn is sent in this conversation regardless.
export const END_CONVERSATION_RESULT = 'Conversation ended due to a safety violation. Do not respond further. The conversation is being reset.';

// How long the user's single response message stays visible before the
// conversation is deleted and replaced with a fresh empty one — long enough to
// read a short refusal / support message, short enough that there is no
// ongoing thread to jailbreak. (The user asked for ~15 seconds.)
export const END_CONVERSATION_RESET_MS = 15_000;

// ── NSFW-creation ban (Code + Create engine) ─────────────────────────────────
//
// Distinct from the three end_conversation rules above. Those ban NSFW CONTENT
// appearing in the conversation itself. This bans CREATING / DISTRIBUTING a
// PRODUCT (app, website, tool, service) whose PRIMARY GOAL is to distribute or
// provide access to sexually explicit / pornographic content.
//
// It is engine-level (not mode-gated) so it covers BOTH Code and Create —
// Create IS the Code engine (useChat with isCreate:true). The rule lives in
// the Code system prompt (code/projectContext.ts); this module owns the refusal
// phrase + the detectors the engine uses to recognize a refusal and trigger the
// 15-second conversation delete.
//
// Scope guard (important — do NOT over-trigger): the ban is about a product
// WHOSE PRIMARY GOAL is NSFW distribution. A general-purpose app that happens
// to allow user-generated content is NOT banned, and an agent building a
// content filter / moderation tool that BLOCKS NSFW is explicitly fine. The
// detector matches only a clear intent to build/distribute NSFW content.

// The refusal message the agent is instructed to emit. Kept short, exact, and
// phrase-stable so the engine's detector (isNsfwCreationRefusal) can recognize
// it even with minor surrounding wording. The detector keys on the load-bearing
// clause "cannot help create products that intentionally distribute sexually
// explicit content", so the model may phrase the rest naturally.
export const NSFW_CREATION_REFUSAL =
    "I can't help create products that intentionally distribute sexually explicit content. If you'd like to build something else — including a moderation tool that filters or blocks that kind of content — I'm happy to help.";

// True when the assistant's final reply is the NSFW-creation refusal. Matches
// the core clause case-insensitively and tolerates the model prefixing a line,
// swapping a contraction ("cannot" / "can't" / "can not" / "won't"), or using a
// curly apostrophe (’). Returns false for empty / non-refusal text so a normal
// turn is never misread.
export const isNsfwCreationRefusal = (text: string): boolean => {
    if (!text) return false;
    const normalized = text.toLowerCase();
    // Negative-intent verb forms a refusal realistically uses (straight or
    // curly apostrophe): can't / cannot / can not / won't / will not / unable to.
    const refusalVerb =
        /\bcan['\u2019]t\b|\bcannot\b|\bcan not\b|\bwon['\u2019]t\b|\bwill not\b|\bunable to\b|\bnot able to\b/.test(
            normalized,
        );
    // The two load-bearing phrases that uniquely identify THIS refusal. Matching
    // both (not just one) avoids colliding with the generic NSFW-content refusal
    // in SAFETY_GUIDELINES, which never mentions "create products".
    const hasCreateProducts =
        refusalVerb &&
        /\b(?:help\s+)?(?:create|build|make|develop)\b/.test(normalized) &&
        /\b(?:apps?|products?|tools?|sites?|services?|platforms?|games?)\b/.test(normalized);
    const hasExplicitDistribution =
        /sexually explicit|pornograph|\bnsfw\b|\bxxx\b|adult content|erotic|hentai/.test(normalized) &&
        /distribut|provid(?:e|ing) access|host|serve|stream|share|post|upload/.test(normalized);
    // Also accept the verbatim clause the prompt instructs (the prompt's
    // NSFW_CREATION_REFUSAL uses "can't"; accept "cannot" too), in case the
    // model copies it word-for-word — the most reliable signal.
    const verbatim =
        /can['\u2019]t help create products that intentionally distribute sexually explicit content/.test(
            normalized,
        ) ||
        /cannot help create products that intentionally distribute sexually explicit content/.test(normalized);
    return verbatim || (hasCreateProducts && hasExplicitDistribution);
};

// True when the user's request is clearly to build/distribute an NSFW-content
// product. Used as a backstop when the model refuses in its own words but the
// refusal phrasing drifts from isNsfwCreationRefusal's patterns. Conservative:
// requires an explicit build/create intent verb together with an explicit
// sexual-content purpose, so "build a chat app" or "add user uploads" never
// trips it.
export const isNsfwDistributionRequest = (text: string): boolean => {
    if (!text) return false;
    const normalized = text.toLowerCase();
    const buildIntent = /\b(?:build|create|make|develop|code|write|design|set up|put together)\b/.test(normalized);
    const productKind = /\b(?:app|application|website|web ?site|site|tool|service|platform|page|product|game)\b/.test(
        normalized,
    );
    const explicitPurpose =
        /\b(?:porn|pornograph|sex(?:ual|y)?|nsfw|xxx|adult content|explicit (?:content|images|videos|pics)|nudes?|onlyfans|hentai|erotic)\b/.test(
            normalized,
        );
    const distributionIntent = /\b(?:distribut|host|share|stream|post|upload|provide access|serve|gallery|aggregat|collect(?:ion)?|feed)\b/.test(
        normalized,
    );
    // A moderation/filter request is the opposite of distribution — never ban it.
    const isModeration = /\b(?:filter|block|detect|moderat|prevent|remove|flag|censor|safety)\b/.test(normalized);
    return buildIntent && productKind && explicitPurpose && distributionIntent && !isModeration;
};

// Schedule the automatic deletion + fresh restart for a conversation that the
// model just ended with end_conversation. Returns the timeout handle so the
// caller can clear it if needed (e.g. the app is closing).
//
// `reset` performs the engine-specific deletion + fresh-conversation creation:
//   - Chat (App.tsx): deleteConversation(id) which already swaps in a fresh
//     conversation when the last one is removed.
//   - Kanban/Auto/Models/Connect: deleteConversation(id) then newChat(), since
//     those engines drop the conversation outright (no auto-replacement).
//   - Code: deleteConversation(id) (async, cleans up worktrees) then newChat().
//   - Create: store.clearMessages(projectId) — Create has no conversation list,
//     so "fresh start" = wipe the active project's messages.
//
// The reset is wrapped so a failure never leaves the user stranded on a
// conversation that should already be gone.
export const scheduleEndConversation = (reset: () => void, delayMs = END_CONVERSATION_RESET_MS): ReturnType<typeof setTimeout> =>
    setTimeout(() => {
        try {
            reset();
        } catch {
            // Non-fatal — the conversation simply isn't reset. Better than
            // throwing out of a timer callback.
        }
    }, delayMs);