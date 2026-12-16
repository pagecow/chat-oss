// Sub-agent stuck-loop detection — the two pure helpers behind it.
//
// The KEY DISTINCTION these encode: long execution time is NOT a problem by
// itself, only infinite no-progress loops are. A sub-agent that has been working
// for 30 minutes but is actively making edits and advancing should NEVER be
// flagged. So "progress" is defined as ANY of: a new file touched, a different
// last assistant message, or a new DISTINCT tool call. Only when ALL THREE are
// unchanged across two checks is the sub-agent looping through the same
// investigation steps without advancing.
//
// 🔴 2026-08-17 fix — "a new tool call" used to mean "toolCallCount went up",
// i.e. ANY tool-result turn counted as progress. That made the detector blind to
// the exact loop that burned a full Ollama cloud quota in ~15 minutes: a
// sub-agent re-reading the same file (or re-running the same search) hundreds of
// times. Every repeat bumped the count, so the 7-minute check always saw
// "progress" and never fired. The count is now a SET of distinct tool-call
// signatures (tool name + content hash): re-reading appBridgeProxy.js 200 times
// collapses to ONE signature, so a repeat loop is correctly seen as no progress.
//
// 🔴 These live HERE, not in useChat.ts, on purpose. useChat.ts is a
// React hook module: importing it pulls in React, the Tauri bridge, the DB layer
// and (transitively) `lib/appRuntime.ts`, which does `import appThemeCss from
// './appTheme.css?raw'` — so `npx tsx` dies with ERR_UNKNOWN_FILE_EXTENSION on
// the .css before it can even report a missing export. Keeping the decision
// logic in a dependency-free module is what lets stuckLoop.test.ts drive it from
// a plain object in a bare tsx process. Same split, same reason, as
// codeAgentTools.ts. See AGENTS.md, "The tests ARE the harness".
//
// History: this shipped in d5640b5 together with its test, was lost from
// useChat.ts in a later merge (leaving the test importing symbols that no
// longer existed), and is restored here in the refined form from be29d0c.

import type { ChatMessage } from '../../components/ChatPanel';

/**
 * A progress snapshot for a running sub-agent, captured so two checks a few
 * minutes apart can be compared. The goal is NOT to measure how much work was
 * done — it is to detect whether ANY forward motion happened at all.
 */
export interface SubagentProgressSnapshot {
    /** Every file path the sub-agent has touched so far, deduped + sorted. */
    filesChangedPaths: string[];
    /** djb2 hash of the trimmed LAST assistant message (stable across whitespace). */
    lastMessageHash: string;
    /** Distinct tool-call signatures (tool name + content hash) across every
     *  assistant message so far. A repeated identical call collapses to one
     *  entry — re-reading the same file 200 times is NOT 200 units of progress. */
    toolCallSignatures: string[];
    /** When this snapshot was captured (logging/bookkeeping only — never affects
     *  the progress decision). */
    capturedAt: number;
}

/**
 * djb2 string hash. Returns the hash as a string so it is stable across
 * serialisation. The empty string hashes to '5381' (the djb2 seed), which the
 * unit tests pin down.
 */
function djb2(text: string): string {
    let hash = 5381;
    for (let i = 0; i < text.length; i += 1) {
        hash = (hash * 33) ^ text.charCodeAt(i);
    }
    // Coerce to a 32-bit unsigned int then to string, matching the classic djb2.
    return String(hash >>> 0);
}

/**
 * Build a progress snapshot from a sub-agent's live messages.
 *
 * `filesChangedPaths` is the deduped, sorted set of every `fileChanges[].path`
 * across the transcript (a re-edit of the same file does not add a second entry,
 * so that case relies on the message-hash and tool-signature signals instead).
 * `toolCallSignatures` is the deduped, sorted set of `tool_name + ':' + djb2(content)`
 * for every `tool`-role replay turn across every assistant message — a repeated
 * identical call (same tool, same result) collapses to one signature, so a
 * sub-agent re-reading the same file or re-running the same search forever is
 * correctly seen as making no progress. `lastMessageHash` is the djb2 hash of
 * the trimmed content of the LAST assistant message, so trailing-whitespace
 * differences can't fake progress.
 */
export function computeSubagentProgressFromMessages(
    messages: readonly ChatMessage[],
): SubagentProgressSnapshot {
    const files = new Set<string>();
    const toolSignatures = new Set<string>();
    let lastAssistantContent = '';
    for (const message of messages) {
        if (message.role === 'assistant') {
            // The last assistant message in iteration order wins (messages are
            // oldest-first), so a single pass leaves the final one's content here.
            if (typeof message.content === 'string') lastAssistantContent = message.content;
            for (const turn of message.replayTurns ?? []) {
                if (turn.role === 'tool') {
                    const name = turn.tool_name ?? 'tool';
                    toolSignatures.add(`${name}:${djb2(turn.content)}`);
                }
            }
            for (const change of message.fileChanges ?? []) {
                files.add(change.path);
            }
        }
    }
    return {
        filesChangedPaths: Array.from(files).sort(),
        lastMessageHash: djb2(lastAssistantContent.trim()),
        toolCallSignatures: Array.from(toolSignatures).sort(),
        capturedAt: Date.now(),
    };
}

/**
 * Decide whether two progress snapshots (taken a few minutes apart) show forward
 * motion. Progress is ANY of: a new file was touched, the last assistant message
 * changed, or a new DISTINCT tool call was made. Only when ALL THREE are
 * identical is the sub-agent looping through the same investigation steps without
 * advancing — the stuck loop. `capturedAt` is deliberately ignored: two snapshots
 * taken at different times but with identical work signals are NOT progress.
 */
export function subagentHasProgress(
    prev: SubagentProgressSnapshot,
    next: SubagentProgressSnapshot,
): boolean {
    if (prev.filesChangedPaths.length !== next.filesChangedPaths.length) return true;
    for (let i = 0; i < next.filesChangedPaths.length; i += 1) {
        if (prev.filesChangedPaths[i] !== next.filesChangedPaths[i]) return true;
    }
    if (prev.lastMessageHash !== next.lastMessageHash) return true;
    if (prev.toolCallSignatures.length !== next.toolCallSignatures.length) return true;
    for (let i = 0; i < next.toolCallSignatures.length; i += 1) {
        if (prev.toolCallSignatures[i] !== next.toolCallSignatures[i]) return true;
    }
    return false;
}
