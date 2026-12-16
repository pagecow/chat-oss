// Pure plan-approval logic split out of useChat.ts so the two Plan-card
// build paths — "Approve & build" (Agent mode) and "Approve & build (Auto)"
// (Auto mode) — share ONE implementation and can be unit-tested without
// rendering the React hook.
//
// Both `approvePlan` and `approvePlanAuto` in useChat.ts are thin useCallback
// wrappers over `approvePlanInMode`, differing only in the `mode` they pass:
// 'agent' (per-command approval pauses) vs 'auto' (autonomous, no pauses). The
// engine stamps the chosen plan message `planStatus: 'approved'` in the history
// handed to the turn (runTurn rebuilds messages from that history, so a separate
// patch would be clobbered), exactly as the original inline `approvePlan` did.
//
// Run the tests: npx tsx src/code/turn/planAutoBuild.test.ts

import type { CodeMode } from '../codeEngineTypes';
import type { ChatMessage } from '../../components/ChatPanel';

// The follow-up prompt sent after a plan is approved, in whichever mode the
// user chose. Exported so the test pins the exact wording the turn receives.
export const PLAN_BUILD_PROMPT =
    'Implement the plan above. Make the changes with your tools, then give a short summary of what you did.';

// The minimal conversation shape approvePlanInMode needs — the full Code
// Conversation satisfies this, but tests can pass a slimmed object.
export interface PlanApprovalConversation {
    id: string;
    messages: ChatMessage[];
}

export interface PlanApprovalDeps {
    conversation: PlanApprovalConversation | null | undefined;
    messageId: string;
    // Which mode to run the plan in: 'agent' (per-command approval) or 'auto'
    // (autonomous). Accepting the full CodeMode union keeps the signature honest
    // even though only those two are meaningful here.
    mode: CodeMode;
    // True when a turn is already running for this conversation (the existing
    // `runsRef.current.has(conversation.id)` guard) — bails out to avoid a
    // second concurrent turn.
    isRunning: boolean;
    setMode: (mode: CodeMode) => void;
    runTurn: (
        conversationId: string,
        history: ChatMessage[],
        content: string,
        options?: { mode: CodeMode },
        images?: string[],
    ) => unknown;
}

/**
 * Approve a Plan-mode answer and start building it in the chosen mode.
 *
 * Mirrors the original inline `approvePlan` body: switch mode, rebuild history
 * with the plan message stamped `planStatus: 'approved'`, then run a turn that
 * asks the agent to implement the plan. Returns true when a turn was started,
 * false when the guard rejected it (no conversation, or a turn already running).
 */
export function approvePlanInMode(deps: PlanApprovalDeps): boolean {
    const { conversation, messageId, mode, isRunning, setMode, runTurn } = deps;
    // Guard: nothing to build, or a turn is already running for this chat.
    if (!conversation || isRunning) return false;
    setMode(mode);
    const history = conversation.messages.map((message) =>
        message.id === messageId ? { ...message, planStatus: 'approved' as const } : message,
    );
    void runTurn(conversation.id, history, PLAN_BUILD_PROMPT, { mode });
    return true;
}