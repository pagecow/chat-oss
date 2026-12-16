// 🔴 CONNECT ON THE SHARED ENGINE — the thin adapter, not a rewrite.
//
// Card 6 (engine unification): Connect's agent used to be its own ~1.4k-line
// loop (`useConnectChat.ts`), a fork of the same loop Code/Create run. This
// module replaces that loop with a call into the real engine plus a boundary
// adapter, so an engine improvement lands in Connect automatically instead of
// being re-implemented here.
//
// 🔴 WHY AN ADAPTER AND NOT A PANE REWRITE. `ConnectChatPane` reads 23 members
// off its engine, and two of them are spelled differently from the Code engine's
// (`effort`/`setEffort` vs `thinkLevel`/`setThinkLevel`). Renaming them in the
// pane would touch a 1057-line component and make the rollback a diff instead of
// a revert. Everything else lines up member-for-member — the two interfaces are
// the same 26 names in the same order — which is the structural evidence that
// these were forks of one loop rather than different designs. So: adapt at the
// boundary, leave the pane untouched.
//
// What Connect brings to the shared engine, and nothing else:
//   • its TOOLS          — lib/connectTools.ts (list/enable/disable/reconnect/
//                          test/remove/add-custom), via a per-turn executor
//   • its SYSTEM PROMPT  — CONNECT_AGENT_PREAMBLE + the live connections block,
//                          in place of the Code agent's repo instruction
//   • its HONESTY PASS   — the once-per-turn reconciliation when the model
//                          claims a connection change nothing actually made
//   • its STORAGE        — the same SQLite domain its chats already live in,
//                          read through the additive widening in connectStorage
// The engine supplies everything else: streaming, retries, compaction, the token
// gauge, mid-turn queueing, ask_question, end_conversation, MCP tools.

import { useCallback, useMemo } from 'react';
import type { AppSection } from '../components/SectionSwitcher';
import type { KanbanChatProps } from '../kanban/KanbanSection';
import type { KanbanStore } from '../kanban/useKanbanStore';
import { useChat } from '../code/useChat';
import { INERT_CODE_SESSION } from '../code/inertCodeSession';
import type { SurfacePrompt } from '../lib/chatSurfaces';
import { useMcpTools } from '../lib/mcpRuntime';
import type { ThinkLevel } from '../lib/ollama';
import { connectToolDefinitions, serializeServers } from '../lib/connectTools';
import { buildConnectSystemContent, openConnectTurn } from './connectSurface';
import { connectStorage } from './connectStorage';
import type { ConnectChatEngine } from './useConnectChat';

export function useConnectEngine({
    chat,
    kanban,
    section,
}: {
    chat: KanbanChatProps;
    /** The board store. Connect advertises NO Kanban tools (its families are
     *  core/connect/web/mcp), so this is read-only plumbing the engine needs for
     *  its shared `boards` member — never a way for Connect to touch a board. */
    kanban: KanbanStore;
    section?: AppSection;
}): ConnectChatEngine {
    // The live MCP tool list. Not passed as surfaceTools — the engine advertises
    // MCP tools itself for any surface with the `mcp` family — but its identity
    // is the signal that a server connected or dropped, which is exactly when the
    // connections block below has to be rebuilt.
    const mcpTools = useMcpTools();

    const surfacePrompt: SurfacePrompt = useMemo(
        () => ({
            context: serializeServers(),
            // The gauge popover has always called this "Connections". Keep it.
            contextKey: 'servers',
            contextLabel: 'Connections',
            // Connect has always fetched URLs the user pastes (its old engine
            // called extractUrls at the top of every turn). Keep it.
            fetchMessageUrls: true,
            build: buildConnectSystemContent,
        }),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [mcpTools],
    );

    const engine = useChat({
        chat,
        // Connect has no project. See code/inertCodeSession.ts — the shared
        // instance keeps the engine's memo dependencies stable by construction.
        code: INERT_CODE_SESSION,
        kanban,
        section,
        viewingSection: 'connect',
        surface: 'connect',
        storage: connectStorage,
        surfaceTools: connectToolDefinitions,
        surfaceTurn: openConnectTurn,
        surfacePrompt,
    });

    // ── The boundary adapter ────────────────────────────────────────────────
    // Only two members are actually spelled differently; the rest pass straight
    // through. `newChat` and `deleteConversation` are narrowed rather than
    // renamed — the Code engine's take an extra argument / return a promise the
    // Connect pane neither passes nor awaits.
    const newChat = useCallback(() => engine.newChat(null), [engine]);
    // 🔴 `think` means different things on the two sides. Connect's TurnOptions
    // carries a ThinkLevel ('low' | 'medium' | …) — the effort the user picked on
    // the edit form for THIS re-run; the Code engine's `think` is a legacy
    // boolean it ignores, and its per-turn effort field is `thinkLevel`. Passing
    // the level through under the old name would type-error at best and be
    // silently dropped at worst, which is how an edit re-run at "high" quietly
    // runs at the chat's old effort.
    const editMessage = useCallback(
        (
            messageId: string,
            content: string,
            options?: { model?: string; think?: ThinkLevel },
            images?: string[],
        ) =>
            engine.editMessage(
                messageId,
                content,
                options
                    ? { ...(options.model ? { model: options.model } : {}), ...(options.think ? { thinkLevel: options.think } : {}) }
                    : undefined,
                images,
            ),
        [engine],
    );
    const deleteConversation = useCallback(
        (id: string) => {
            void engine.deleteConversation(id);
        },
        [engine],
    );

    return useMemo(
        () => ({
            conversations: engine.conversations,
            activeConversationId: engine.activeConversationId,
            activeConversation: engine.activeConversation,
            isStreaming: engine.isStreaming,
            isActiveAwaiting: engine.isActiveAwaiting,
            runStatusById: engine.runStatusById,
            tokenUsage: engine.tokenUsage,
            isCompacting: engine.isCompacting,
            modelName: engine.modelName,
            setModelName: engine.setModelName,
            // 🔴 The one real mismatch. Connect's pane says "effort", the engine
            // says "thinkLevel". `effort` is non-optional in ConnectChatEngine
            // and the engine's is `ThinkLevel | undefined`, so the fallback is
            // part of the adapter, not a cast: an unset level means the model's
            // own default, which the pane renders as "medium".
            effort: (engine.thinkLevel ?? 'medium') as ThinkLevel,
            effortLevels: engine.effortLevels,
            thinkingSupported: engine.thinkingSupported,
            setEffort: engine.setThinkLevel,
            setActiveConversationId: engine.setActiveConversationId,
            newChat,
            deleteConversation,
            renameConversation: engine.renameConversation,
            send: engine.send,
            editMessage,
            answerActive: engine.answerActive,
            stop: engine.stop,
            queuedMessages: engine.queuedMessages,
            queuedById: engine.queuedById,
            cancelQueued: engine.cancelQueued,
            // The pane's type says Promise; the engine's fires and forgets (it
            // aborts the live turn and sends the queued message as the next one,
            // with nothing for a caller to await). Wrap rather than change either
            // side — the pane never awaits it.
            sendQueuedNow: async (queuedId: string) => {
                engine.sendQueuedNow(queuedId);
            },
        }),
        [engine, newChat, deleteConversation, editMessage],
    );
}
