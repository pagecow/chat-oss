// Kanban tools inside a Code turn, including `plan_board`'s bulk build.
//
// 🔴 Code offers NO board tools at all — not even the read-only get_board — until
// the user @-attaches a board, and the board it acts on is the ATTACHED one, never
// whatever board happens to be globally active elsewhere in the app. This handler
// is the backstop for that rule: assembleCodeTools already filters the advertised
// list, and a regression there does not throw, it silently widens what the model
// may do. So each gate is re-checked here with an error the model can act on.
//
// The gates, in order:
//
//   project-level tools .... never available in Code at all (create_project etc.)
//   no attached board ...... unavailable, with a pointer to @-attach or propose_task
//   no executor ............ shouldn't happen; refuse rather than crash the turn
//   read-only + mutating ... blocked, and ENDS the turn (a real local change was
//                            attempted, so the switch-to-Agent banner belongs here)
//
// Extracted from the ~1,100-line if/else in useChat.ts. The executor arrives
// injected: lib/kanbanTools reaches the Kanban store, and the store is React.

import { capToolResult } from '../../lib/context';
import type { ToolCall } from '../../lib/ollama';
import type { ToolOutcome, TurnToolContext } from './toolContext';

/** The bulk-build plan `plan_board` compiles a single call into. */
export type PlannedBoard =
    | { ok: false; error: string }
    | { ok: true; steps: { call: ToolCall }[] };

/** The subset of the Kanban executor a Code turn uses. */
export interface BoardExecutor {
    execute(call: ToolCall): string;
    planBoard(call: ToolCall): PlannedBoard;
}

export interface BoardToolContext extends TurnToolContext {
    /** Null when board tools aren't offered for this turn. */
    boardExecutor: BoardExecutor | null;
    /** The @-attached board this turn acts on; null when none is attached. */
    readonly boardId: string | null;
    /** Kanban project-level tools, which Code never offers. */
    isProjectLevelTool(toolName: string): boolean;
    /** Board tools a read-only turn may still call (reads). */
    isReadOnlyBoardTool(toolName: string): boolean;
    /**
     * A board tool other than a read succeeded. The turn's self-verification is
     * FILE-based, so without this a board-only edit ("added a card") looks like an
     * unfulfilled claim just because no file changed.
     */
    markBoardMutated(): void;
}

const PLAN_BOARD = 'plan_board';
const GET_BOARD = 'get_board';

/** Every Kanban tool call in a Code turn. */
export function handleBoardTool(ctx: BoardToolContext): ToolOutcome {
    if (ctx.isProjectLevelTool(ctx.toolName)) {
        ctx.toolResult(
            `Error: ${ctx.toolName} is not available in Code — Kanban project-level changes are out of scope here. For cross-repo coding work, use propose_task instead.`,
        );
        return 'next';
    }
    if (ctx.boardId === null) {
        ctx.toolResult(
            'Error: no Kanban board is @-attached to this conversation, so board tools are unavailable. Ask the user to @-attach the board in the composer, or use propose_task for cross-repo coding work.',
        );
        return 'next';
    }
    const executor = ctx.boardExecutor;
    if (!executor) {
        ctx.toolResult('Error: Kanban tools are unavailable right now.');
        return 'next';
    }
    if (ctx.readOnly && !ctx.isReadOnlyBoardTool(ctx.toolName)) {
        ctx.blockReadOnly();
        ctx.toolResult(
            `Read-only mode (Plan/Ask): the board cannot be changed here. (${ctx.toolName} was not run.)`,
        );
        return 'endTurn';
    }
    if (ctx.toolName === PLAN_BOARD) {
        // plan_board compiles one call into a list of ordinary board operations and
        // applies them in order — the bulk "build me this board" path.
        const planned = executor.planBoard(ctx.call);
        if (!planned.ok) {
            ctx.toolResult(planned.error);
            ctx.gear(PLAN_BOARD, planned.error);
            return 'next';
        }
        const summaries = planned.steps.map((step) => executor.execute(step.call));
        if (planned.steps.length > 0) ctx.markBoardMutated();
        ctx.toolResult(capToolResult(summaries.join('\n') || 'Built the board.', PLAN_BOARD));
        ctx.gear(PLAN_BOARD, `applied ${planned.steps.length} step(s)`);
        return 'next';
    }
    const result = executor.execute(ctx.call);
    // A read never counts as a mutation, and neither does a failure — the executor
    // reports both its successes and its errors as prose.
    if (ctx.toolName !== GET_BOARD && !result.startsWith('Error')) ctx.markBoardMutated();
    ctx.toolResult(capToolResult(result, ctx.toolName));
    // get_board returns the whole serialised board; the transcript gets a hint.
    ctx.gear(ctx.toolName, ctx.toolName === GET_BOARD ? 'read the board' : result);
    return 'next';
}
