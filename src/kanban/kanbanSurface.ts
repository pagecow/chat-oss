// 🔴 KANBAN'S SURFACE DEFINITION — what the board agent brings to the shared
// engine. PURE (no React, no bridge), like connectSurface.ts and modelsSurface.ts.
//
// 🔴 KANBAN IS THE SURFACE THAT BRINGS NO TOOLS. Connect and Models each hand the
// engine their own verbs; Kanban's verbs are already IN the engine — Code, Create
// and Chat all reach the board through the same `kanbanToolDefinitions` +
// `handleBoardTool` path, gated by the `kanbanFull` family. So Kanban declares
// the families it wants and supplies only a prompt and a verify pass. Its two
// differences from the other callers of those tools are handled in the engine,
// where the gates already live:
//   • the board it acts on is the ACTIVE one, not an @-attachment (its chats ARE
//     about a project; everywhere else golden rule #6 still stands), and
//   • the project-level verbs (create_project / open_project / rename_project /
//     delete_project) are available, because Kanban IS the projects app.
//
// Everything here is transcribed from `useKanbanChat.ts`, not redesigned.

import type { SurfaceTurn } from '../lib/chatSurfaces';
import { SAFETY_GUIDELINES, SYSTEM_PROMPT_SUFFIX } from '../lib/systemPrompt';
import { ASK_QUESTION_HINT } from '../lib/askQuestion';
import { WEB_SEARCH_HINT, WEB_SEARCH_HINT_BACKGROUND } from '../lib/webTools';
import {
    BOARD_PREAMBLE,
    BOARD_TOOLS_HINT,
    buildBoardVerifyPrompt,
    makesBoardClaims,
    NO_BOARD_TOOLS_HINT,
    TRUTHFUL_REPORTING_HINT,
} from '../lib/kanbanTools';

// The Kanban chat renders in a narrow (~300px) sidebar, so answers must stay
// brief. Copied verbatim — the wording is load-bearing for how the pane reads.
const CONCISE_INSTRUCTION =
    'You are answering inside a narrow sidebar with very little space, so keep replies short — usually one to three brief sentences. Avoid headings and long bulleted lists unless the user explicitly asks for them, and after you change the board with a tool, confirm what you did in just a few words.';

/**
 * Kanban's system message: the user's prompt, the concise reminder, and either a
 * fresh snapshot of the active board or — when none is open but tools are on —
 * the hint that the model can create/open projects.
 */
export const buildKanbanSystemContent = (input: {
    systemPrompt: string;
    context: string;
    toolsEnabled: boolean;
    contextPreamble: string;
    webSearch: boolean;
    webBackground: boolean;
}): string => {
    const { systemPrompt, context, toolsEnabled, contextPreamble, webSearch, webBackground } = input;
    const parts = [systemPrompt + SYSTEM_PROMPT_SUFFIX, SAFETY_GUIDELINES, CONCISE_INSTRUCTION];
    if (context) {
        parts.push(BOARD_PREAMBLE);
        if (toolsEnabled) parts.push(BOARD_TOOLS_HINT);
        parts.push(context);
    } else if (toolsEnabled) {
        parts.push(NO_BOARD_TOOLS_HINT);
    }
    if (toolsEnabled) parts.push(TRUTHFUL_REPORTING_HINT);
    if (webSearch) parts.push(webBackground ? WEB_SEARCH_HINT_BACKGROUND : WEB_SEARCH_HINT);
    if (toolsEnabled) parts.push(ASK_QUESTION_HINT);
    if (contextPreamble) parts.push(contextPreamble);
    return parts.filter(Boolean).join('\n\n');
};

/** What the surface needs to know at turn end, injected so this module stays
 *  pure. `startedEmpty` is read at TURN START (a chat that began empty existed
 *  only to create the project it is now being filed into). */
export interface KanbanTurnHooks {
    startedEmpty: boolean;
    /** File this chat into a project the model created this turn. */
    fileChatInto: (boardId: string) => void;
    /** Open a FRESH chat in that project instead, leaving this one intact. */
    openFreshChatIn: (boardId: string) => void;
}

/**
 * Open one Kanban turn.
 *
 * `execute` always returns null: Kanban advertises no tools of its own, so a
 * name reaching here is genuinely not Kanban's and the engine must say so. It is
 * never called in practice — the engine only routes names in `surfaceTools`,
 * which is empty for this surface — but the contract is answered honestly rather
 * than left to an assumption about dispatch order.
 */
export const openKanbanTurn = (hooks: KanbanTurnHooks): SurfaceTurn => ({
    execute: async () => null,
    // Kanban's mutations run through the ENGINE's board executor, so this is
    // always false and the engine's own `boardMutated` is what actually answers
    // "did anything change?" (it ORs the two).
    mutated: () => false,
    makesClaims: makesBoardClaims,
    buildVerifyPrompt: (claims, engineState) => {
        // 🔴 The board as the ENGINE's executor sees it — it holds this turn's own
        // writes. A fresh executor would show pre-turn state and would confront a
        // model that genuinely did the work.
        const board = engineState.readBoard();
        if (!board || !board.startsWith('# Kanban board')) return null;
        return buildBoardVerifyPrompt(claims, board);
    },
    claimsFallback: 'that you changed the board',
    finish: ({ createdBoardIds }) => {
        // If the model spun up a new project this turn, decide where this chat
        // belongs. A chat that began empty existed only to create the project, so
        // move it in; an ongoing chat is left intact and a fresh empty chat opens
        // in the new project instead. createBoard already made it active.
        if (createdBoardIds.length === 0) return;
        const newProjectId = createdBoardIds[createdBoardIds.length - 1];
        if (hooks.startedEmpty) hooks.fileChatInto(newProjectId);
        else hooks.openFreshChatIn(newProjectId);
    },
});
