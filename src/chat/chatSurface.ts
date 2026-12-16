// 🔴 THE CHAT SECTION'S SURFACE DEFINITION — what the general assistant brings
// to the shared engine. PURE (no React, no bridge), like the other three.
//
// 🔴 THERE IS NO `useChatEngine` ADAPTER, AND THAT IS DELIBERATE. The other three
// migrated surfaces each got one, because each replaced a hook. Chat's engine was
// ~790 lines inline in App.tsx, and the sidebar's recency/position machinery
// (whose ordering encodes two already-fixed bugs — the "reported flash" and the
// cross-window churn absorber) reads that state directly. Wrapping it in a hook
// would have meant reordering that machinery around the wrapper for no gain, so
// the engine is mounted inline where the loop used to be. What made THAT possible
// was narrowing the engine's declared dependency to `EngineChatProps` — the
// twelve fields it actually reads — instead of the whole composer bundle, which
// is assembled ~3000 lines later.
//
// `lib/surfaceMigrationParity.test.ts` derives which surfaces are live from
// App.tsx, so this arrangement is pinned rather than assumed.
//
// 🔴 CHAT BRINGS NO TOOLS AND NO CONTEXT BLOCK. Like Kanban, its board verbs are
// the engine's own; unlike Kanban, it has no live snapshot of its own — the board
// reaches it through the "@"-mention preamble, and only when the user attaches
// one. So this surface supplies a prompt, an extra preamble, and a verify pass,
// and nothing else. That is the whole shape of a general assistant: the engine's
// loop with the repo agent's toolset and instruction taken away.
//
// Transcribed from App.tsx's inline turn loop, not redesigned.

import type { SurfaceTurn } from '../lib/chatSurfaces';
import { SAFETY_GUIDELINES, SYSTEM_PROMPT_SUFFIX } from '../lib/systemPrompt';
import { ASK_QUESTION_HINT } from '../lib/askQuestion';
import { WEB_SEARCH_HINT, WEB_SEARCH_HINT_BACKGROUND } from '../lib/webTools';
import {
    BOARD_TOOLS_HINT,
    buildBoardVerifyPrompt,
    makesBoardClaims,
    NO_BOARD_TOOLS_HINT,
    TRUTHFUL_REPORTING_HINT,
} from '../lib/kanbanTools';

/**
 * The Chat section's system message.
 *
 * 🔴 `boardAttached` decides which board hint the model gets, and it is passed in
 * rather than derived from `context` — Chat has no context block to derive it
 * from (its board arrives inside the mention preamble). Getting it wrong is not
 * cosmetic: the two hints describe DIFFERENT toolsets, and telling a model it
 * can edit a board it was never given is how a ghost-tool round starts.
 */
export const buildChatSystemContent = (input: {
    systemPrompt: string;
    toolsEnabled: boolean;
    boardAttached: boolean;
    contextPreamble: string;
    webSearch: boolean;
    webBackground: boolean;
}): string => {
    const { systemPrompt, toolsEnabled, boardAttached, contextPreamble, webSearch, webBackground } = input;
    // SAFETY_GUIDELINES is FIRST (right after the base prompt) and unconditional
    // — it overrides every other instruction in every section.
    const parts = [systemPrompt + SYSTEM_PROMPT_SUFFIX, SAFETY_GUIDELINES];
    if (toolsEnabled) {
        // Joined with a blank line into ONE part, exactly as the inline engine
        // assembled them — the parts are re-joined with '\n\n' below, so pushing
        // them separately would be identical; kept as-is to stay transcription.
        parts.push(`${boardAttached ? BOARD_TOOLS_HINT : NO_BOARD_TOOLS_HINT}\n\n${TRUTHFUL_REPORTING_HINT}`);
    }
    if (contextPreamble) parts.push(contextPreamble);
    if (webSearch) parts.push(webBackground ? WEB_SEARCH_HINT_BACKGROUND : WEB_SEARCH_HINT);
    if (toolsEnabled) parts.push(ASK_QUESTION_HINT);
    return parts.filter(Boolean).join('\n\n');
};

/**
 * Open one Chat turn. Like Kanban: no tools of its own, so `mutated` is always
 * false and the engine's own board/file signals are what answer "did anything
 * change?" (it ORs them in).
 */
export const openChatTurn = (): SurfaceTurn => ({
    execute: async () => null,
    mutated: () => false,
    makesClaims: makesBoardClaims,
    buildVerifyPrompt: (claims, engineState) => {
        // The board as the ENGINE's executor sees it — it holds this turn's own
        // writes. Null (or anything that is not a board) means there is nothing to
        // reconcile against, and the pass is skipped rather than invented.
        const board = engineState.readBoard();
        if (!board || !board.startsWith('# Kanban board')) return null;
        return buildBoardVerifyPrompt(claims, board);
    },
    claimsFallback: 'that you changed the board',
});
