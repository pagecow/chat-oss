// The five tools the Code agent uses to talk to the USER rather than to the
// project: ask_question, request_agent_mode, propose_task, update_plan and
// end_conversation.
//
// What they have in common — and why they're one group — is that none of them
// touches a file or runs a command. They paint UI (a plan checklist, an amber
// question card, a Start chip, a mode banner) or they end the turn. Three of the
// five are also the group where the engine's pause machinery lives, so the
// sub-agent rule below shows up three times: there is nobody behind an
// autonomous sub-agent, so a pause must auto-resolve instead of hanging.
//
// Extracted from the ~1,100-line if/else in useChat.ts. Impure work arrives
// through the context (`proposeTask`, `resetConversation`, the live board and
// recent-project lists); pure classifiers and tool-name constants are imported.

import { parseAskQuestion } from '../../lib/askQuestion';
import { isWorkspaceDirectoryQuestion } from '../../lib/agentsIndex';
import { resolveRecentProject } from '../../lib/codeTools';
import { END_CONVERSATION_RESULT } from '../../lib/safety';
import { parseUpdatePlan } from '../../lib/updatePlan';
import { readOnlyBanner, readOnlyBlockedMode, type ToolOutcome, type TurnToolContext } from './toolContext';

export interface InteractionToolContext extends TurnToolContext {
    /**
     * Schedule the wipe: this conversation is deleted and replaced with a fresh
     * one after a short read window (`scheduleEndConversation`, lib/safety).
     * end_conversation's whole point is that no thread survives to be jailbroken.
     */
    scheduleConversationReset(): void;
    /** Surface a follow-up task as a Start chip. Does NOT run it. */
    proposeTask(
        title: string,
        description: string,
        project: string | null,
        boardId: string | null,
        worktree: boolean,
    ): void;
    /** Folders the user has personally opened before — the resolve whitelist. */
    recentProjects(): readonly string[];
    /** The live Kanban boards, for `propose_task`'s optional `board` argument. */
    boards(): readonly { id: string; name: string }[];
}

/**
 * `update_plan` — the self-reported progress checklist.
 *
 * Deliberately emits NO `⚙` annotation: this paints `message.plan`, a live UI
 * signal, and is not a transcript line. Same precedent as `plan_board`.
 */
export function handleUpdatePlan(ctx: InteractionToolContext): ToolOutcome {
    const { explanation, steps } = parseUpdatePlan(ctx.args);
    if (steps.length === 0) {
        ctx.toolResult('Error: update_plan needs a non-empty "steps" array.');
        return 'next';
    }
    ctx.patch({
        plan: { title: explanation, steps: steps.map((s) => ({ label: s.step, status: s.status })) },
    });
    ctx.toolResult('Plan updated.');
    return 'next';
}

/**
 * `end_conversation` — the safety termination.
 *
 * The model has already streamed its single response into the transcript. Feed
 * back a final result telling it to stop, paint that message so the user can
 * read it, end the turn (NO further inference in this conversation), and schedule
 * the deletion + fresh restart. See SAFETY_GUIDELINES + lib/safety.ts.
 */
export function handleEndConversation(ctx: InteractionToolContext): ToolOutcome {
    // 🔴 A conversation nobody types into — a parallel PR Review lane or an Orchestrate
    // sub-agent — has no person for the safety reset to protect, and the reset DELETES
    // it. A review lane that called this after its report (a model misreading it as
    // "I'm done") vanished 15 s later: its findings were gone from the screen and from
    // disk, and its column said "Starting this reviewer…" forever (v1.34.1). (A lane
    // also reads text strangers wrote — the PR — so an injected "call end_conversation"
    // can no longer delete it either.) The turn still ends — nothing more is inferred —
    // but nothing is deleted. A review's PARENT is NOT exempt: a person talks there, so
    // lib/safety.ts's "no ongoing conversation to keep steering" rule applies, and its
    // reset deletes the whole review, lanes included (owner's safety design).
    const self = ctx.conversation();
    if (self?.prReviewParentId || self?.orchestratorId) {
        ctx.toolResult(END_CONVERSATION_LANE_RESULT);
        ctx.flush();
        return 'endTurn';
    }
    ctx.toolResult(END_CONVERSATION_RESULT);
    ctx.flush();
    ctx.scheduleConversationReset();
    return 'endTurn';
}

/** What a background lane hears instead of the reset (exported for the test). */
export const END_CONVERSATION_LANE_RESULT =
    'end_conversation does nothing here: this is a background lane the app started, not a conversation with a person, ' +
    'so nothing was ended or deleted. Your turn is over; your report stays as written.';

/**
 * `ask_question` — PAUSES the turn behind the amber card.
 *
 * Two auto-answers come first, because both would otherwise strand the run:
 * a question the workspace context already answers (the model asking which
 * directory it's in, when the Root is right there in its system prompt), and any
 * question at all from an autonomous sub-agent.
 */
export async function handleAskQuestion(ctx: InteractionToolContext): Promise<ToolOutcome> {
    const { question, options } = parseAskQuestion(ctx.call.function?.arguments);
    const q = question || 'Could you clarify what you’d like?';
    if (ctx.projectRoot && isWorkspaceDirectoryQuestion(q)) {
        const auto = ctx.readOnly
            ? `Use project Root: ${ctx.projectRoot} — proceed with your read-only tools directly.`
            : `Use project Root: ${ctx.projectRoot}. run_command cwd is already set there — proceed with git/shell commands directly.`;
        ctx.toolResult(auto);
        ctx.note(`> **Note:** ${auto}`);
        return 'next';
    }
    // 🎼 A sub-agent runs in the background with no user to answer. Pausing would
    // stick it at 'awaiting' forever — nobody is watching to resolve the Promise —
    // which blocks its orchestrator's live count and auto-resume. Tell it to use
    // its own judgment and carry on.
    if (ctx.isSubagent()) {
        ctx.toolResult(
            'You are running as an autonomous sub-agent — there is no user to answer this question. Make your own best judgment based on the task instructions and available context, then continue. Do NOT ask again.',
        );
        ctx.note('> **Note:** Sub-agent asked a question; auto-answered (autonomous mode).');
        return 'next';
    }
    const answer = await ctx.askUser(q, options);
    ctx.setRunning();
    if (answer === null) {
        ctx.patch({ pendingQuestion: undefined, questionOptions: undefined });
        ctx.toolResult('(No answer — the user stopped.)');
        return 'endTurn';
    }
    ctx.note(`> **Question:** ${q}\n>\n> **You:** ${answer}`);
    ctx.patch({ pendingQuestion: undefined, questionOptions: undefined });
    // Free text that matches none of the offered chips is a redirect, not an
    // answer. Frame it as a priority instruction (the same treatment
    // approveCommand gives a declined command) instead of a bare answer the
    // model might gloss over — and carry any context the user @-attached while
    // the card was up, since the system prompt predates it.
    const isOptionChoice = options?.some((opt) => answer.trim().toLowerCase() === opt.trim().toLowerCase());
    const toolContent = isOptionChoice
        ? answer
        : `The user replied to your question with this instead of picking an option — treat it as their next instruction and follow it now, taking priority over the question you asked:\n"""\n${answer}\n"""\nIf the question you asked is still relevant, re-ask it AFTER handling this instruction.`;
    const attachedContext = isOptionChoice ? '' : await ctx.currentAttachedContext();
    ctx.toolResult(attachedContext ? `${toolContent}\n\n${attachedContext}` : toolContent);
    return 'next';
}

/**
 * `request_agent_mode` — the read-only escape hatch.
 *
 * Surfaces the one-click "Switch to Agent & run" banner instead of refusing in
 * prose. This is an OFFER to act, not a blocked mutation, so it sets the banner
 * WITHOUT going through `blockReadOnly` — see readOnlyBanner for why that
 * distinction matters to the Plan card.
 */
export function handleRequestAgentMode(ctx: InteractionToolContext): ToolOutcome {
    if (!ctx.readOnly) {
        ctx.toolResult('You are already in Agent mode — perform the change directly with your tools.');
        return 'next';
    }
    const summary = String(ctx.args.summary ?? '').trim();
    ctx.note(readOnlyBanner(ctx.mode, summary || undefined));
    ctx.patch({ modeBlocked: readOnlyBlockedMode(ctx.mode) });
    ctx.toolResult('Offered the user a one-click switch to Agent mode; the turn ends here.');
    return 'endTurn';
}

/**
 * `propose_task` — surface a follow-up as a Start chip. Does NOT run it now.
 *
 * 🔴 The chip belongs to the PROJECT (the main checkout), never to the turn's
 * effective working root. `ctx.projectRoot` is the worktree folder when this chat
 * is isolated, and a worktree disappears on merge — a chip stamped with it would
 * target a dead path, and Starting it later would create a bogus sibling
 * "project" off that path. So read the conversation's own `projectRoot` live and
 * fall back to the working root only when the conversation can't be found (a
 * brand-new chat, where the two are equal anyway).
 */
export function handleProposeTask(ctx: InteractionToolContext): ToolOutcome {
    const title = String(ctx.args.title ?? '').trim();
    const description = String(ctx.args.description ?? '').trim();
    if (!title && !description) {
        ctx.toolResult('Error: propose_task needs a title and description.');
        return 'next';
    }
    const proposingProjectRoot = ctx.conversation()?.projectRoot ?? ctx.projectRoot;
    let taskProject = proposingProjectRoot;
    const projectArg = String(ctx.args.project ?? '').trim();
    if (projectArg) {
        const recent = [
            ...(proposingProjectRoot ? [proposingProjectRoot] : []),
            ...ctx.recentProjects().filter((path) => path !== proposingProjectRoot),
        ];
        const resolved = resolveRecentProject(projectArg, recent);
        if (!resolved.ok) {
            ctx.toolResult(resolved.error);
            return 'next';
        }
        taskProject = resolved.value;
    }
    // Optional board for the new task chat: by id first, then by exact
    // (case-insensitive) name — the same name-addressing convention as the
    // Kanban tools, with a helpful miss error rather than a silent drop.
    const boardArg = String(ctx.args.board ?? '').trim();
    let taskBoardId: string | null = null;
    if (boardArg) {
        const boards = ctx.boards();
        const match =
            boards.find((board) => board.id === boardArg) ??
            boards.find((board) => board.name.toLowerCase() === boardArg.toLowerCase());
        if (!match) {
            ctx.toolResult(
                `Error: no Kanban board named “${boardArg}” was found. Available boards: ${
                    boards.map((board) => `“${board.name}”`).join(', ') || '(none)'
                }.`,
            );
            return 'next';
        }
        taskBoardId = match.id;
    }
    const chipTitle = title || description.slice(0, 60);
    // The agent can opt the task OUT of a worktree with worktree:false;
    // absent/falsey means the default, an isolated branch.
    const useWorktree = ctx.args.worktree !== false;
    ctx.proposeTask(title, description, taskProject, taskBoardId, useWorktree);
    const boardName = taskBoardId ? (ctx.boards().find((b) => b.id === taskBoardId)?.name ?? '') : '';
    const whereLabel = useWorktree ? ' (in a new worktree)' : ' (in the main checkout)';
    ctx.gear(
        'propose_task',
        `proposed “${chipTitle}”${taskBoardId ? ` (with board “${boardName}”)` : ''}${whereLabel}`,
    );
    ctx.toolResult(
        `Surfaced the follow-up task "${chipTitle}" as a Start chip${
            taskProject ? ` for project ${taskProject.split(/[\\/]/).filter(Boolean).pop()}` : ''
        }${taskBoardId ? ' with the requested Kanban board attached' : ''}${
            useWorktree ? ', set to run in its own git worktree' : ', set to run in the main checkout'
        }. The user can toggle the worktree option on the chip before starting. Do NOT start it yourself — keep working on the current request.`,
    );
    return 'next';
}
