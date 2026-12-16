// 🔴 KANBAN ON THE SHARED ENGINE — the thin adapter.
//
// Card 6, Phase 3b, surface 3 of 4. `useKanbanChat.ts` stays in the repo as the
// rollback path; App.tsx's one line is the whole revert.
//
// 🔴 KANBAN BRINGS NO TOOLS. Connect and Models each hand the engine their own
// verbs. Kanban's verbs are already IN the engine — Code, Create and Chat all
// reach the board through the same tool definitions and the same
// `handleBoardTool` — so this surface declares the `kanbanFull` family and
// supplies only a prompt and a verify pass. Its two differences are handled in
// the engine, where the gates already live: the board it acts on is the ACTIVE
// one (its chats ARE about a project), and the project-level verbs are allowed
// (it IS the projects app).
//
// 🔴 THE @-ATTACHMENTS STAY HOOK-LEVEL STATE, deliberately. The Code engine
// stores attachments PER CONVERSATION; Kanban's live on the hook, so they persist
// as the user switches chats and are cleared on New chat. Mapping them onto the
// engine's per-conversation attachments would be a quieter, better-looking
// design AND a behaviour change the user never asked for. They are kept here and
// fed to the engine as the surface's `extraPreamble`, so what the agent sees is
// byte-identical to what it saw before.

import { useCallback, useMemo, useRef, useState } from 'react';
import type { AppSection } from '../components/SectionSwitcher';
import type { KanbanChatProps } from './KanbanSection';
import type { KanbanStore } from './useKanbanStore';
import { useChat } from '../code/useChat';
import { INERT_CODE_SESSION } from '../code/inertCodeSession';
import type { SurfacePrompt } from '../lib/chatSurfaces';
import type { ThinkLevel } from '../lib/ollama';
import { buildMentionPreamble, type AttachedBoard } from '../lib/mentions';
import { buildFilePreamble, buildProjectPreamble, type AttachedFile } from '../lib/files';
import { buildKanbanSystemContent, openKanbanTurn } from './kanbanSurface';
import { kanbanStorage } from './kanbanStorage';
import type { KanbanChatEngine } from './useKanbanChat';

export function useKanbanEngine({
    chat,
    kanban,
    section,
}: {
    chat: KanbanChatProps;
    kanban: KanbanStore;
    section?: AppSection;
}): KanbanChatEngine {
    // "@"-attached context, hook-level exactly as the engine this replaces had it.
    const [attachedBoards, setAttachedBoards] = useState<AttachedBoard[]>([]);
    const [attachedFiles, setAttachedFiles] = useState<AttachedFile[]>([]);
    const [attachedProjectRoots, setAttachedProjectRoots] = useState<string[]>([]);
    const [projectPreambles, setProjectPreambles] = useState<Record<string, string>>({});

    const clearAttachments = useCallback(() => {
        setAttachedBoards([]);
        setAttachedFiles([]);
        setAttachedProjectRoots([]);
        setProjectPreambles({});
    }, []);

    // The "@"-attached boards and files, serialized into one preamble — folded
    // into every turn's system message and counted toward the gauge. Boards are
    // re-serialized from the live kanban.boards each time, so an "@"-attached
    // board stays in sync with edits made to it elsewhere.
    const contextPreamble = useMemo(
        () =>
            [
                buildMentionPreamble(attachedBoards, kanban.boards),
                buildFilePreamble(attachedFiles),
                // Project preambles are cached strings (built async on attach).
                attachedProjectRoots.map((root) => projectPreambles[root]).filter(Boolean).join('\n\n'),
            ]
                .filter(Boolean)
                .join('\n\n'),
        [attachedBoards, attachedFiles, kanban.boards, attachedProjectRoots, projectPreambles],
    );

    // A fresh snapshot of the ACTIVE board — Kanban's context block, the analog
    // of Code's project context. Re-serialized whenever the board mutates, so the
    // gauge and the request agree about what is being sent.
    const boardSnapshot = useMemo(
        () => (kanban.activeBoardId ? kanban.serializeBoardForContext(kanban.activeBoardId) : ''),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [kanban.activeBoardId, kanban.boards, kanban.serializeBoardForContext],
    );

    // 🔴 Declared before the engine so the turn factory can read it: the factory
    // needs to know whether the chat was empty when the turn STARTED (a chat that
    // began empty existed only to create the project it may be filed into), and
    // the engine's own conversations array is not available until after the call.
    const conversationsRef = useRef<{ id: string; messages: unknown[]; messagesLoaded?: boolean }[]>([]);
    const pendingFreshChatRef = useRef<((boardId: string) => void) | null>(null);
    const patchRef = useRef<KanbanChatEngine['moveConversationToBoard'] | null>(null);

    const surfacePrompt: SurfacePrompt = useMemo(
        () => ({
            context: boardSnapshot,
            // The gauge popover has always called this "Board snapshot". Keep it.
            contextKey: 'board',
            contextLabel: 'Board snapshot',
            extraPreamble: contextPreamble,
            // As its old engine did — a link pasted into a board chat gets read.
            fetchMessageUrls: true,
            build: buildKanbanSystemContent,
        }),
        [boardSnapshot, contextPreamble],
    );

    const surfaceTurn = useCallback(
        ({ conversationId }: { conversationId: string }) => {
            const convo = conversationsRef.current.find((entry) => entry.id === conversationId);
            // A lazy sidebar stub is NOT empty — it just is not loaded yet.
            const startedEmpty = Boolean(convo && convo.messagesLoaded !== false && convo.messages.length === 0);
            return openKanbanTurn({
                startedEmpty,
                fileChatInto: (boardId) => patchRef.current?.(conversationId, boardId),
                openFreshChatIn: (boardId) => pendingFreshChatRef.current?.(boardId),
            });
        },
        [],
    );

    const engine = useChat({
        chat,
        code: INERT_CODE_SESSION,
        kanban,
        section,
        viewingSection: 'kanban',
        surface: 'kanban',
        storage: kanbanStorage,
        // 🔴 Kanban acts on the board the user is LOOKING at — its chats are about
        // a project. Every other surface stays @-attachment-only (golden rule #6).
        surfaceBoardId: kanban.activeBoardId ?? null,
        // No surfaceTools: Kanban's verbs are the engine's own board tools.
        surfaceTurn,
        surfacePrompt,
    });

    conversationsRef.current = engine.conversations;

    // ── Conversation CRUD, in Kanban's own terms ────────────────────────────
    const newChat = useCallback(
        (targetBoardId?: string): string => {
            // A fresh chat starts with no "@"-attached context.
            clearAttachments();

            const boardExists = (id: string | null | undefined): id is string =>
                !!id && kanban.boards.some((board) => board.id === id);

            let boardId: string;
            if (boardExists(targetBoardId)) {
                // Land the chat in the named project and make it the active board.
                boardId = targetBoardId;
                kanban.setActiveBoardId(boardId);
            } else if (boardExists(kanban.activeBoardId)) {
                boardId = kanban.activeBoardId;
            } else {
                const recent = [...kanban.boards].sort((a, b) => b.updatedAt - a.updatedAt)[0];
                if (recent) {
                    boardId = recent.id;
                    kanban.setActiveBoardId(recent.id);
                } else {
                    // createBoard seeds To Do + Done and makes the new board active.
                    boardId = kanban.createBoard().id;
                }
            }

            // 🔴 The board is SEEDED, not patched afterwards. The engine reuses an
            // empty active chat rather than stacking blank ones, and sets the active
            // id through setState — so there is no id to patch until the next
            // render, and the chat would be ungrouped in between.
            engine.newChat(null, { boardId });
            return boardId;
        },
        [clearAttachments, engine, kanban],
    );

    const moveConversationToBoard = useCallback(
        (conversationId: string, boardId: string | null) => {
            const target = engine.conversations.find((conversation) => conversation.id === conversationId);
            // No-op when it's already there (treat undefined boardId as null).
            if (!target || (target.boardId ?? null) === (boardId ?? null)) return;
            // Bump recency so the chat surfaces at the top of its new project.
            engine.patchConversation(conversationId, { boardId }, { touch: true });
            // When moving the chat you're viewing, follow it: switch the board pane
            // to the new project and drop any "@" context so the old board doesn't
            // carry over. The auto-attached context tracks the active board, so this
            // makes the conversation's metadata context the new project's board.
            if (conversationId === engine.activeConversationId) {
                if (boardId) kanban.setActiveBoardId(boardId);
                clearAttachments();
            }
        },
        [clearAttachments, engine, kanban],
    );

    // The turn-end hooks, wired through refs so the (stable) turn factory above
    // reaches the CURRENT callbacks rather than the ones captured at mount.
    patchRef.current = moveConversationToBoard;
    pendingFreshChatRef.current = (boardId: string) => {
        newChat(boardId);
    };

    // ── "@" attachments ─────────────────────────────────────────────────────
    const attachBoard = useCallback((board: AttachedBoard) => {
        setAttachedBoards((prev) => (prev.some((entry) => entry.id === board.id) ? prev : [...prev, board]));
    }, []);
    const removeBoard = useCallback((id: string) => {
        setAttachedBoards((prev) => prev.filter((board) => board.id !== id));
    }, []);
    const attachFile = useCallback((file: AttachedFile) => {
        setAttachedFiles((prev) =>
            prev.some((entry) => entry.name === file.name && entry.content === file.content) ? prev : [...prev, file],
        );
    }, []);
    const removeFile = useCallback((id: string) => {
        setAttachedFiles((prev) => prev.filter((file) => file.id !== id));
    }, []);
    const attachProject = useCallback((path: string) => {
        const trimmed = path.trim();
        if (!trimmed) return;
        setAttachedProjectRoots((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
        void buildProjectPreamble(trimmed).then((preamble) => {
            if (preamble) setProjectPreambles((prev) => ({ ...prev, [trimmed]: preamble }));
        });
    }, []);
    const detachProject = useCallback((path: string) => {
        const trimmed = path.trim();
        setAttachedProjectRoots((prev) => prev.filter((root) => root !== trimmed));
        setProjectPreambles((prev) => {
            if (!(trimmed in prev)) return prev;
            const next = { ...prev };
            delete next[trimmed];
            return next;
        });
    }, []);

    const deleteConversation = useCallback(
        (id: string) => {
            void engine.deleteConversation(id);
        },
        [engine],
    );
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
                    ? {
                          ...(options.model ? { model: options.model } : {}),
                          ...(options.think ? { thinkLevel: options.think } : {}),
                      }
                    : undefined,
                images,
            ),
        [engine],
    );

    return useMemo(
        () => ({
            conversations: engine.conversations,
            activeConversationId: engine.activeConversationId,
            activeConversation: engine.activeConversation,
            activeTailPreview: engine.activeTailPreview,
            isStreaming: engine.isStreaming,
            isActiveAwaiting: engine.isActiveAwaiting,
            runStatusById: engine.runStatusById,
            tokenUsage: engine.tokenUsage,
            isCompacting: engine.isCompacting,
            modelName: engine.modelName,
            setModelName: engine.setModelName,
            effort: (engine.thinkLevel ?? 'medium') as ThinkLevel,
            effortLevels: engine.effortLevels,
            thinkingSupported: engine.thinkingSupported,
            setEffort: engine.setThinkLevel,
            setActiveConversationId: engine.setActiveConversationId,
            newChat,
            deleteConversation,
            renameConversation: engine.renameConversation,
            markUnread: engine.markUnread,
            moveConversationToBoard,
            attachedBoards,
            attachedFiles,
            attachBoard,
            removeBoard,
            attachFile,
            removeFile,
            attachedProjectRoots,
            attachProject,
            detachProject,
            send: engine.send,
            editMessage,
            answerActive: engine.answerActive,
            stop: engine.stop,
            queuedMessages: engine.queuedMessages,
            queuedById: engine.queuedById,
            cancelQueued: engine.cancelQueued,
            sendQueuedNow: async (queuedId: string) => {
                engine.sendQueuedNow(queuedId);
            },
        }),
        [
            engine,
            newChat,
            deleteConversation,
            editMessage,
            moveConversationToBoard,
            attachedBoards,
            attachedFiles,
            attachedProjectRoots,
            attachBoard,
            removeBoard,
            attachFile,
            removeFile,
            attachProject,
            detachProject,
        ],
    );
}
