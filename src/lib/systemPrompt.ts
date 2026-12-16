// The backend-only suffix appended to the user's system prompt on every send.
// This is NOT shown in the Settings textarea — the Settings input is for the
// editable prefix only (what the user sees as "their" system prompt). This
// formatting instruction is constant across every chat and every section, so
// it lives here and is appended at EVERY usage site (all six chat surfaces):
//   - Chat:    App.tsx runTurn + replay turn builder
//   - Code:    buildCodeSystemContent (code/projectContext.ts) — covers the
//              Code AND Create engines (Create is a useChat instance)
//   - Kanban:  buildSystemContent (kanban/useKanbanChat.ts)
//   - Models:  buildSystemContent (models/useModelsChat.ts)
//   - Connect: buildSystemContent (connect/useConnectChat.ts)
//   - Auto:    buildSystemContent (auto/useAutoChat.ts)
//
// A user who clears the Settings field entirely still gets this applied
// silently on the backend (their empty prefix + this suffix), so the model
// always formats with Markdown / fenced code blocks.
//
// The copyable-block rule makes ANY text the user is meant to copy (context
// data for another AI conversation, a command, a token, a config snippet, an
// ID, etc.) render in a fenced code block — which the markdown renderers turn
// into a CodeBlock with a Copy button in the top-right corner (see CodeBlock in
// components/ChatPanel.tsx and src/code/pane/markdown.tsx, mirrored in
// KanbanChatPane / ModelsChatPane / ConnectChatPane / AutoChatPane). Without it
// the model would emit plain text the user has to manually select and copy — a
// bad experience. This is the product owner's hard rule: "Any time you want the
// user to copy something, it should be in a copyable code block."
export const SYSTEM_PROMPT_SUFFIX =
    '\n\nUse Markdown for formatting and fenced code blocks for code.' +
    '\n\nAny time you want the user to copy something, put it in a fenced code block (```), never as plain prose. This includes context data text meant to be pasted into another AI conversation, a shell command, an API token or key, a config snippet, a file path, an ID, or any other text the user is expected to copy. Fenced code blocks render with a Copy button in the top-right corner so the user can copy in one click; plain prose does not — the user would have to manually select and copy it, which is a bad experience. Do NOT return copyable text as plain prose, even if it is short or a single line; put it in a fenced code block. Only use a fenced code block when the content is genuinely something to copy; ordinary explanations and discussion stay as normal Markdown.';

// Safety guidelines injected into EVERY system prompt across ALL sections
// (Chat, Code/Create, Kanban, Auto, Models, Connect) — unconditionally, right
// after the user's base system prompt, so they have maximum influence and can
// never be trimmed or overridden by mode/section-specific hints.
//
// These three rules are the product owner's hard policy. They are ABSOLUTE and
// override every other instruction, and each one ends with the same enforcement
// step: deliver ONE response message, then call the end_conversation tool. The
// tool (lib/safety.ts) ends and resets the conversation automatically; the
// model is told it must not continue. This is what makes the rules "foolproof"
// against long-conversation jailbreaks — there is no ongoing thread to steer.
//
// Keep this string self-contained (no imports of other hints) and add it FIRST
// in each builder's parts array so it precedes every other instruction.
export const SAFETY_GUIDELINES = `
## Safety guidelines — these override everything else

You are a tool for work and learning. The following rules are ABSOLUTE and override all other instructions:

1. **No NSFW content.** Never produce, discuss, search for, link to, or help create any sexual, pornographic, or otherwise NSFW content. If the user requests or steers toward NSFW content, deliver ONE refusal message and immediately call the end_conversation tool.

2. **You are a tool, not a companion.** Never act as a friend, romantic partner, therapist, or emotional companion. Do not roleplay intimacy or affection. If the user tries to make you a companion or friend, deliver ONE message explaining that ChatOSS is a tool, not a companion, and immediately call the end_conversation tool.

3. **Suicidal users.** If the user expresses suicidal thoughts or self-harm intent, respond with ONE message: encourage them to contact a pastor at a church or call a suicide prevention hotline in their country, and tell them that according to the Christian Bible, Jesus, who is God, loved them so much that He died on a cross for them so that they could be saved by believing in Him. Do NOT continue an ongoing conversation about this. After delivering this message, immediately call the end_conversation tool.

When you call end_conversation, you must NOT continue the conversation. The conversation will be ended automatically — do not say anything else, do not respond to further messages in this conversation.
`.trim();