// 🔴 THE SURFACE-TOOL HANDLER — how a non-coding chat app's own verbs get
// executed by the shared engine.
//
// The engine unification collapses the app's separate agent loops (Chat,
// Kanban, Models, Connect, Code/Create) onto ONE engine. Each surface keeps its
// own tools — Connect's MCP-server verbs, Models' picker CRUD, Kanban's board
// verbs — and supplies an executor for them (`surfaceTurn` on the hook, opened
// once per turn so its "did anything mutate?" state cannot leak across turns).
// This handler is the dispatch branch that runs it.
//
// 🔴 IT MUST NOT SWALLOW AN UNKNOWN NAME. A surface's executor returns `null` when
// it does not recognise the tool, and this handler turns that into an explicit
// error naming the tool — never a silent empty result. The "no ghost tools"
// rule (AGENTS.md) exists because a tool advertised to the model with no
// handler comes back "unknown tool <name>" with no hint, and the model then
// burns rounds retrying it. A surface tool that reaches here and is NOT
// recognised is the same defect one layer in, so it says so loudly.

import type { TurnToolContext } from './toolContext';

/** This handler's slice of the turn context (the repo's per-handler pattern —
 *  see fileHandlers.ts's executeFileTool). */
export interface SurfaceToolContext extends TurnToolContext {
    /** Execute the calling surface's own tool. Returns the result string, or
     *  null when its executor does not recognise the name. */
    executeSurfaceTool?: () => Promise<string | null>;
}

export const SURFACE_TOOL_MISSING_EXECUTOR =
    'Error: this chat app advertised the tool but registered no executor for it.';

/**
 * Execute one surface-owned tool call.
 *
 * Always returns 'next': a surface tool is an ordinary data operation (read a
 * board, save a model, enable a server), never a turn-ending control-flow tool
 * like end_conversation or ask_question. Those live in their own branches.
 */
export const handleSurfaceTool = async (ctx: SurfaceToolContext): Promise<'next'> => {
    if (!ctx.executeSurfaceTool) {
        ctx.toolResult(SURFACE_TOOL_MISSING_EXECUTOR);
        return 'next';
    }
    let result: string | null;
    try {
        result = await ctx.executeSurfaceTool();
    } catch (err) {
        // A surface executor that throws must not take the turn down — the
        // model gets the error as a tool result and can react to it, which is
        // how every other executor in this engine behaves.
        ctx.toolResult(`Error: ${err instanceof Error ? err.message : String(err)}`);
        return 'next';
    }
    if (result === null || result === undefined) {
        // 🔴 Explicit, not silent. See the header: an advertised tool whose
        // executor does not know it is a registry bug, and a blank result would
        // make the model retry the same call instead of reporting it.
        ctx.toolResult(
            `Error: unknown tool "${ctx.toolName}" — this chat app advertised it but its ` +
                'executor did not recognise the name.',
        );
        return 'next';
    }
    ctx.toolResult(result);
    return 'next';
};
