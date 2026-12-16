// The context a single tool call is dispatched with.
//
// `streamAssistantReply`'s tool dispatch used to be one flat ~1,100-line
// if/else over the tool name, reaching straight into ~30 enclosing closure
// variables. That made it untestable in the way that mattered: the branch
// logic could only run inside a live React hook with a Tauri bridge behind it,
// so the ONE function deciding what the Code agent does with a tool call had no
// coverage at all — `tsc` was the entire safety net (see AGENTS.md's note on
// why this extraction was deferred in 0.9.6).
//
// The handler groups in this directory take an explicit context object instead.
// That is what makes them drivable from a plain object in a `npx tsx` test —
// the extraction and the tests are the same piece of work, not two.
//
// 🔴 Two invariants the shape of this interface exists to protect:
//
//  1. **Nothing here may be a captured prop value.** `streamAssistantReply` is
//     created ONCE per engine instance and never rebuilt, so anything read
//     directly from props or a sibling `useCallback` is pinned to MOUNT time —
//     that silently broke three things at once in 0.9.6. Every live read on this
//     interface is therefore a FUNCTION (`conversation()`, `isSubagent()`,
//     `boards()`), called when the handler runs, never a field snapshotted when
//     the context was built.
//  2. **UI state set before an `await` must be cleared in a `finally`.** That's
//     what `withRunningTool` is for; handlers should never hand-roll
//     `patch({ runningTool })` around an await.
//
// Each handler group narrows this base with the extra dependencies it needs (see
// e.g. ShellToolContext). Impure dependencies — file I/O, `agentExec`, the app
// installer, the preview prober — are always injected rather than imported, so a
// test can stub them; pure helpers and tool-name constants are imported directly.

import type { ChatMessage } from '../../components/ChatPanel';
import type { ToolCall } from '../../lib/ollama';
import type { CodeMode } from '../codeEngineTypes';
import type { CodeConversation } from '../types';

/**
 * What a handler returns in place of the loop's `continue` / `break`.
 *
 * `'next'` — this call is done, dispatch the next one in the batch.
 * `'endTurn'` — stop the whole turn after this call (the loop's `endTurn = true;
 * break;`). Handlers must not throw to end a turn and must not skip their tool
 * result before returning: every call in an assistant `tool_calls` list needs
 * exactly one paired result, contiguously, or OpenRouter rejects the replay.
 */
export type ToolOutcome = 'next' | 'endTurn';

export interface TurnToolContext {
    /** The tool being dispatched (`call.function.name`, or `'tool'` if absent). */
    readonly toolName: string;
    /** Parsed arguments — providers send an object OR a JSON string. */
    readonly args: Record<string, unknown>;
    /** The raw call, for executors that re-parse the arguments themselves. */
    readonly call: ToolCall;
    /** The conversation this turn belongs to. */
    readonly conversationId: string;
    /** The turn's mode, fixed at turn start. */
    readonly mode: CodeMode;
    /** `blocksProjectWrites(mode)` — Plan/Ask AND PR Review. Every handler that
     *  could change the project (file writes, memory, publish, worktree merge, MCP
     *  and app tools, Kanban edits, mutating HTTP) checks this. It is NOT "no shell":
     *  PR Review keeps `run_command` (behind lib/prReviewPolicy.ts), so the shell
     *  and background handlers test `isReadOnlyMode(mode)` instead. */
    readonly readOnly: boolean;
    /** The turn's effective working root (a worktree folder when isolated). */
    readonly projectRoot: string | null;
    /** The turn's abort signal — Stop. */
    readonly signal: AbortSignal;

    /**
     * Push the ONE tool result this call owes the model. `name` defaults to the
     * dispatched tool; pass it only when padding results for OTHER calls.
     */
    toolResult(content: string, name?: string): void;
    /** Append a markdown block to the visible transcript and paint it. */
    note(block: string): void;
    /** Append a `⚙ \`tool\` — detail` annotation and paint it. */
    gear(tool: string, detail?: string, subject?: string): void;
    /** Repaint the assistant message from the current accumulators. */
    flush(): void;
    /** Patch this turn's assistant message. */
    patch(fields: Partial<ChatMessage>): void;
    /** 🔴 Run an awaited tool with the live spinner, cleared in a `finally`. */
    withRunningTool<T>(name: string, detail: string, fn: () => Promise<T>): Promise<T>;
    /**
     * Update the running tool's detail line while it is still running.
     *
     * For the long tools that are really a SEQUENCE — a Launch batch is five git
     * worktree checkouts and five CLI boots, minutes end to end — where one fixed
     * label ("starting 5 agents") sits unchanged the whole time and is
     * indistinguishable from a hang. A no-op when no tool is running, so it can
     * never resurrect a spinner `withRunningTool`'s `finally` has cleared.
     */
    progress(detail: string): void;
    /**
     * Pause the turn for the user (amber card / approval card) and wait. Resolves
     * to `null` when the user pressed Stop instead of answering. Every caller must
     * `setRunning()` afterwards or the chat sticks at 'awaiting'.
     */
    askUser(question: string, options?: string[]): Promise<string | null>;
    /** Restore 'running' after an `askUser` pause. */
    setRunning(): void;
    /**
     * Plan/Ask tried to act: render the read-only banner, flag the turn so the
     * finalizer doesn't dress the reply up as a plan, and offer the one-click
     * switch to Agent. `requested` completes "Switch to Agent mode and I'll …".
     */
    blockReadOnly(requested?: string): void;
    /** This turn's conversation, read LIVE (the user may have changed it mid-turn). */
    conversation(): CodeConversation | undefined;
    /**
     * Is this an autonomous sub-agent? There is no user behind one, so every
     * would-be pause (a question, a command approval, a publish confirmation)
     * must auto-resolve instead — a sub-agent parked at 'awaiting' hangs its
     * orchestrator's live count and auto-resume forever.
     */
    isSubagent(): boolean;
    /**
     * Any board/file context the user @-attached MID-turn, while a card was up.
     * The turn's system prompt was built before that, so a free-text answer has
     * to carry it or the model can't see what they just attached.
     */
    currentAttachedContext(): Promise<string>;
}

/** Which blocking mode a turn is in — the three that share the banner. */
export function readOnlyBlockedMode(mode: CodeMode): 'plan' | 'ask' | 'pr-review' {
    return mode === 'plan' ? 'plan' : mode === 'pr-review' ? 'pr-review' : 'ask';
}

/**
 * The "I didn't change anything, switch to Agent and I will" line.
 *
 * Two callers, deliberately: `blockReadOnly` (the model TRIED to act and was
 * stopped) and `request_agent_mode` (the model OFFERED to act and is asking).
 * They render identically to the user but differ in one respect — only the
 * former sets `actionBlocked`, because a Plan turn that produces a real plan and
 * then offers to execute it must still render as a Plan card with "Approve &
 * build", not collapse into a plain "Switch to Agent" reply. Same sentence, so
 * it lives in one place; different bookkeeping, so they stay separate calls.
 *
 * 🔎 PR Review gets its own wording: "Ask mode is read-only" would be a lie there
 * (it is not Ask, and it can run commands) and would send the user hunting for a
 * mode they are not in.
 */
export function readOnlyBanner(mode: CodeMode, requested?: string): string {
    const blocked = readOnlyBlockedMode(mode);
    const subject =
        blocked === 'pr-review'
            ? 'PR Review mode never changes your project, so I didn’t make any changes.'
            : `${blocked === 'plan' ? 'Plan' : 'Ask'} mode is read-only, so I didn’t make any changes.`;
    return `_${subject}${requested ? ` Switch to Agent mode and I’ll ${requested}.` : ''}_`;
}
