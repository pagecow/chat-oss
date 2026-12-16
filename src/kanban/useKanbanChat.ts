// The Kanban chat engine: conversation state, persistence, and the streaming turn
// loop for the chat that lives in the Kanban section. It is a sibling of App.tsx's
// chat flow but entirely separate — its own conversations (stored under the CHAT_*
// keys in storage.ts), so the Kanban chat never mixes with the Chat section.
//
// Chats are grouped by the project (board) they belong to via the conversation's
// boardId; there are no chat folders — projects are the only grouping, and the
// library sidebar nests each project's chats under it.
//
// What's different from the main chat: every turn auto-attaches a Markdown
// snapshot of the currently active board to the system context, so the model can
// always answer "what's on my board?". New conversations also record which board
// they were started against (boardId), and tool calls can mutate that board.
//
// Foundation files are read-only here. We consume the board store via the
// KanbanStore prop and the shared Ollama/context helpers via import.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessage, PlanStep } from '../components/ChatPanel';
import type { AppSection } from '../components/SectionSwitcher';
import type { KanbanChatProps } from './KanbanSection';
import type { KanbanConversation } from './types';
import type { KanbanStore } from './useKanbanStore';
import { loadChatConversations, saveChatConversationsLocal } from './storage';
import { DOMAIN_KANBAN_CHATS, loadFullItem } from '../lib/db';
import type { TailSnapshot } from '../lib/tailPreview';
import { StreamInterruptedError, streamChat, cloudModelErrorHint, isCloudModelName, type ChatTurn, type ThinkLevel, type ToolCall } from '../lib/ollama';
import { resolveModelContextLength, contextIndependentOfOllama } from '../lib/modelContext';
import {
    capToolResult,
    contextWindow,
    estimateConversationTokens,
    estimateText,
    estimateToolDefTokens,
    estimateTurnTokens,
    fitToContext,
    requestBudget,
    splitHistoryTokens,
    type ContextCategory,
} from '../lib/context';
import {
    BOARD_PREAMBLE,
    BOARD_TOOLS_HINT,
    buildBoardVerifyPrompt,
    createKanbanToolExecutor,
    filterKanbanTools,
    kanbanToolDefinitions,
    makesBoardClaims,
    NO_BOARD_TOOLS_HINT,
    TRUTHFUL_REPORTING_HINT,
} from '../lib/kanbanTools';
import { ASK_QUESTION_HINT, ASK_QUESTION_NAME, ASK_QUESTION_TOOL, parseAskQuestion } from '../lib/askQuestion';
import { END_CONVERSATION_NAME, END_CONVERSATION_RESULT, END_CONVERSATION_TOOL, scheduleEndConversation } from '../lib/safety';
import { executeWebTool, WEB_SEARCH_HINT, WEB_SEARCH_HINT_BACKGROUND, WEB_TOOL_NAMES, webToolDefinitions } from '../lib/webTools';
import { executeMcpToolCall, isMcpToolName, mcpToolDefinitions, useMcpTools } from '../lib/mcpRuntime';
import { appToolDefinitions, executeAppToolCall, isAppToolName } from '../lib/globalToolsStore';
import { CloudProxyError, cloudProxyErrorMarkdown, isCloudModel, isPaidCloudUser } from '../lib/cloud';
import { CustomChatError } from '../lib/customChat';
import { isCustomModelName } from '../lib/apiKeys';
import { noteModelUsed } from '../lib/modelRecents';
import { AGE_DEFAULTS, buildHistoryTurns, stripToolAnnotations, requestHasImages, stripImagesFromTurns, TEXT_MODEL_IMAGE_NOTICE } from '../lib/history';
import {
    buildCompactionRequest,
    COMPACT_SOFT_FRACTION,
    compactionSummaryBlock,
    estimateCompactionTokens,
    pickCompactionTarget,
    resolveCompaction,
} from '../lib/compaction';
import { modelSupportsCapability } from '../lib/modelCapabilities';
import { useDbPersist } from '../lib/useDbPersist';
import { useDomainSync } from '../lib/useDomainSync';
import { buildUrlPreamble, extractUrls, fetchUrls } from '../lib/web';
import { buildMentionPreamble, type AttachedBoard } from '../lib/mentions';
import { buildFilePreamble, buildProjectPreamble, type AttachedFile } from '../lib/files';
import { SYSTEM_PROMPT_SUFFIX, SAFETY_GUIDELINES } from '../lib/systemPrompt';
import { dataUrlToBase64 } from '../lib/images';
import { emitQuestionAnswered, useQuestionAnswerListener, useRemoteRunStatus } from '../lib/runStatusSync';
import { cutTrailingStub, isDegenerateStubReply, isVerifyStubReply, STUB_REPLY_NUDGE, STUB_REPLY_NOTICE, STUB_REPLY_TRIMMED_NOTICE } from '../lib/outputGuard';
import { drainQueuedContent, type QueuedMidTurnMessage } from '../code/midTurnSend';

const createId = (): string => `${Date.now()}-${Math.random().toString(16).slice(2)}`;

// Trim a first message into a short conversation title (mirrors the Chat section).
const createTitle = (text: string): string => {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return 'New chat';
    return clean.length > 48 ? `${clean.slice(0, 45)}...` : clean;
};

// The Kanban chat renders in a narrow (~300px) sidebar, so answers must stay
// brief. This is always part of the Kanban chat's system message; the main Chat
// section is unaffected.
const CONCISE_INSTRUCTION =
    'You are answering inside a narrow sidebar with very little space, so keep replies short — usually one to three brief sentences. Avoid headings and long bulleted lists unless the user explicitly asks for them, and after you change the board with a tool, confirm what you did in just a few words.';

// Build the system message for a turn: the user's system prompt, a reminder to
// stay concise, plus either a fresh snapshot of the active board or — when none is
// open but tools are on — a hint that the model can create/open projects. Kept as
// a standalone helper so the token gauge and the request build from exactly the
// same context.
// `contextPreamble` carries any boards/files the user attached with "@" (separate
// from the auto-attached active board) and is appended last so it rides alongside
// the system prompt and is kept by fitToContext rather than trimmed like history.
const buildSystemContent = (
    systemPrompt: string,
    boardSnapshot: string,
    toolsEnabled: boolean,
    contextPreamble = '',
    webSearch = false,
    webBackground = false,
): string => {
    // The user's editable system prompt + the backend-only Markdown suffix
    // (lib/systemPrompt.ts). The suffix isn't shown in Settings; appended here
    // so the Kanban agent formats with Markdown / fenced code blocks too.
    // SAFETY_GUIDELINES is FIRST (right after the base prompt) and unconditional
    // — it overrides every other instruction in every section.
    const parts = [systemPrompt + SYSTEM_PROMPT_SUFFIX, SAFETY_GUIDELINES, CONCISE_INSTRUCTION];
    if (boardSnapshot) {
        parts.push(BOARD_PREAMBLE);
        if (toolsEnabled) parts.push(BOARD_TOOLS_HINT);
        parts.push(boardSnapshot);
    } else if (toolsEnabled) {
        parts.push(NO_BOARD_TOOLS_HINT);
    }
    if (toolsEnabled) parts.push(TRUTHFUL_REPORTING_HINT);
    if (webSearch) parts.push(webBackground ? WEB_SEARCH_HINT_BACKGROUND : WEB_SEARCH_HINT);
    if (toolsEnabled) parts.push(ASK_QUESTION_HINT);
    if (contextPreamble) parts.push(contextPreamble);
    return parts.filter(Boolean).join('\n\n');
};

export interface KanbanChatEngine {
    conversations: KanbanConversation[];
    activeConversationId: string | null;
    activeConversation: KanbanConversation | null;
    // 🔴 DISPLAY ONLY — see CodeChatEngine.activeTailPreview. Optional because the legacy
    // engine in this file (the rollback path) never produces one: the pane then simply
    // waits for the full read, exactly as before.
    activeTailPreview?: TailSnapshot<ChatMessage> | null;
    // True while the chat ON SCREEN is streaming (the composer/transcript use this).
    isStreaming: boolean;
    // True while the chat on screen is paused on an ask_question (amber state).
    isActiveAwaiting: boolean;
    // Live status of every running/awaiting conversation, for the sidebar dots.
    runStatusById: Record<string, 'running' | 'awaiting'>;
    // Context-window usage for the active conversation (system + board + messages
    // + tool schemas), with a per-category breakdown for the gauge popover.
    tokenUsage: { used: number; limit: number; breakdown: ContextCategory[] };
    // True while a background compaction is summarizing this chat's older history.
    isCompacting: boolean;
    // The model the chat on screen uses (its own, independent of other chats), and
    // a setter that stamps this chat + updates the app-wide default for new chats.
    modelName: string;
    setModelName: (model: string) => void;
    // Reasoning effort for the chat on screen and whether its model can reason.
    // Reasoning is always ON for thinking-capable models; effort is the level
    // (low/medium/high/max). effortLevels is the ladder the active model accepts
    // (empty when the model can't think, so the composer hides the selector).
    effort: ThinkLevel;
    effortLevels: ThinkLevel[];
    thinkingSupported: boolean;
    setEffort: (level: ThinkLevel) => void;

    // Selection + conversation CRUD. Chats are grouped by the project they belong
    // to (boardId); there are no chat folders — projects are the only grouping.
    setActiveConversationId: (id: string | null) => void;
    // Starts (or rebinds) a chat in a project and returns the project's id, so the
    // caller can reveal it in the library. Pass a boardId to land the chat in a
    // specific project (e.g. opening that project from the library); omit it to use
    // the open project, else the most recent, else a fresh one.
    newChat: (boardId?: string) => string;
    deleteConversation: (id: string) => void;
    renameConversation: (id: string, name: string) => void;
    /** Manually mark a conversation unread (lights the green sidebar dot). */
    markUnread: (id: string) => void;
    // Move a chat to another project (or null = "No project"). If it's the active
    // chat, the board pane follows it to the new project and any "@" context is
    // dropped, so the conversation's metadata context becomes the new board — the
    // old board is not carried over (the user can "@" it back if they want it).
    moveConversationToBoard: (conversationId: string, boardId: string | null) => void;

    // Context attached to the composer via "@" — other boards and files, on top of
    // the auto-attached active board. Snapshots, so the gauge and sent context stay
    // in sync. Persist across turns; cleared on New chat.
    attachedBoards: AttachedBoard[];
    attachedFiles: AttachedFile[];
    attachBoard: (board: AttachedBoard) => void;
    removeBoard: (id: string) => void;
    attachFile: (file: AttachedFile) => void;
    removeFile: (id: string) => void;
    // Other code projects attached via "@" for read-only context (the project's
    // file tree is folded into the system preamble — the Kanban agent has no file
    // tools to peek with, unlike the Code agent's "project" arg).
    attachedProjectRoots: string[];
    attachProject: (path: string) => void;
    detachProject: (path: string) => void;

    // Messaging
    send: (content: string, images?: string[]) => Promise<void>;
    // Rewind to a previous user message: replace its text and resend, dropping it
    // and every message after it (mirrors the main chat's edit-and-resend). The
    // edit composer carries its own model + reasoning, passed through as options.
    editMessage: (messageId: string, content: string, options?: TurnOptions, images?: string[]) => Promise<void>;
    // Deliver the user's reply to a turn paused on a clarifying question.
    answerActive: (answer: string) => void;
    // Stop one conversation's turn (defaults to the chat on screen).
    stop: (id?: string) => void;

    // 🔴 Mid-turn queued messages (the anti-drop fix). Messages the user sent
    // while a turn was running: they render in the pane's queued strip
    // immediately, are drained into ONE follow-up turn by the live turn's
    // teardown, and are cancellable / sendable-now.
    queuedMessages: QueuedMidTurnMessage[];
    queuedById: Record<string, QueuedMidTurnMessage[]>;
    cancelQueued: (queuedId: string) => void;
    sendQueuedNow: (queuedId: string) => Promise<void>;
}

// Per-turn overrides for model + reasoning effort. A normal send uses the active
// model and the pane's effort selection; an edit-and-resend can pick its own.
export interface TurnOptions {
    model?: string;
    think?: ThinkLevel;
}

export function useKanbanChat({
    chat,
    kanban,
    section,
}: {
    chat: KanbanChatProps;
    kanban: KanbanStore;
    // Which app section is on screen. Used to decide whether a finished background
    // turn should be flagged unread (green dot) — it shouldn't if its chat is the
    // one the user is currently looking at.
    section?: AppSection;
}): KanbanChatEngine {
    const [conversations, setConversations] = useState<KanbanConversation[]>(loadChatConversations);
    const [activeConversationId, setActiveConversationId] = useState<string | null>(
        () => loadChatConversations()[0]?.id ?? null,
    );
    // Per-conversation live run status. A conversation is 'running' while its turn
    // streams and 'awaiting' while paused on an ask_question; absent = idle. Drives
    // the sidebar status dots and the composer, and replaces the old single global
    // isStreaming so multiple chats run at once, in the background, regardless of
    // which one is on screen.
    const [runStatusById, setRunStatusById] = useState<Record<string, 'running' | 'awaiting'>>({});
    const [activeContextLength, setActiveContextLength] = useState<number | null>(null);
    // Boards/files attached via "@" mentions, on top of the auto-attached active
    // board. Snapshots (see AttachedBoard/AttachedFile) so the gauge and sent
    // context stay in sync without re-reading.
    const [attachedBoards, setAttachedBoards] = useState<AttachedBoard[]>([]);
    const [attachedFiles, setAttachedFiles] = useState<AttachedFile[]>([]);
    // Other code projects attached via "@" — their file-tree preambles are built
    // async (listProjectFiles) and cached here by root so the gauge + sent context
    // stay in sync without re-listing on every turn.
    const [attachedProjectRoots, setAttachedProjectRoots] = useState<string[]>([]);
    const [projectPreambles, setProjectPreambles] = useState<Record<string, string>>({});

    // The live machinery per running conversation: its AbortController (to Stop it)
    // and, while paused on a question, the resolver that delivers the user's answer
    // back into the turn loop. Keyed by conversation id; a ref so it survives
    // re-renders without triggering them.
    const runsRef = useRef<Map<string, { abort: AbortController; answer?: (answer: string | null) => void }>>(
        new Map(),
    );
    // Cross-window run overlay: `answerActive` resolves a local run directly, but
    // forwards a REMOTE run's answer over the `question-answered` bus to its owner.
    // Kept in a ref so the stable `answerActive` callback reads the CURRENT overlay.
    const remoteRun = useRemoteRunStatus();
    const remoteRunRef = useRef(remoteRun);
    useEffect(() => {
        remoteRunRef.current = remoteRun;
    }, [remoteRun]);
    // Resolve a cross-window `question-answered` event against our local runsRef.
    useQuestionAnswerListener((conversationId) => runsRef.current.get(conversationId));
    // Latest section + active id, read at turn-completion time to decide whether a
    // finished background turn should be flagged unread (it shouldn't if the user is
    // already looking at that chat). Refs because an in-flight turn would otherwise
    // close over stale values.
    const sectionRef = useRef(section);
    const activeIdRef = useRef(activeConversationId);
    useEffect(() => {
        sectionRef.current = section;
    }, [section]);
    useEffect(() => {
        activeIdRef.current = activeConversationId;
    }, [activeConversationId]);
    // A ref holding the engine's "delete this conversation and start a fresh
    // one" reset fn, so streamAssistantReply (declared above newChat/
    // deleteConversation) can trigger the safety reset without a temporal-dead-
    // zone reference or a dependency-array churn. Updated each render below.
    const resetConversationRef = useRef<(id: string) => void>(() => {});

    // 🔴 Mid-turn queued messages (see midTurnSend.ts). A send while a turn is
    // live no longer drops: it lands HERE, renders in the pane's queued strip,
    // and the live turn's finally (below runTurn) drains it as ONE follow-up
    // turn. Mirrored in queuedRef for synchronous reads from the turn's finally
    // (the exact pattern the Code engine's queuedRef/queuedById pair uses).
    const [queuedById, setQueuedById] = useState<Record<string, QueuedMidTurnMessage[]>>({});
    const queuedRef = useRef(queuedById);
    useEffect(() => {
        queuedRef.current = queuedById;
    }, [queuedById]);
    // Append one message to a conversation's queue (state + the sync ref).
    const queueMessage = useCallback((conversationId: string, content: string, images?: string[]) => {
        const entry: QueuedMidTurnMessage = { id: createId(), content, images };
        setQueuedById((prev) => ({
            ...prev,
            [conversationId]: [...(prev[conversationId] ?? []), entry],
        }));
    }, []);
    // The latest runTurn, published after its declaration below — read by an
    // earlier turn's teardown to drain the queue without a stale closure (the
    // same runTurnRef pattern the Code engine uses).
    const runTurnRef = useRef<typeof runTurn | null>(null);

    const setRunStatus = useCallback((id: string, status: 'running' | 'awaiting' | null) => {
        setRunStatusById((prev) => {
            if (status === null) {
                if (!(id in prev)) return prev;
                const next = { ...prev };
                delete next[id];
                return next;
            }
            if (prev[id] === status) return prev;
            return { ...prev, [id]: status };
        });
    }, []);

    // True while ANY conversation is actively streaming (not just the one on screen —
    // Kanban runs turns in the background). Gates the throttled localStorage write below.
    const anyRunning = useMemo(
        () => Object.values(runStatusById).some((status) => status === 'running'),
        [runStatusById],
    );
    // SQLite is the durable authority. The domain saver diffs by object identity and
    // upserts ONLY changed conversations (a streamed token re-writes one row, never the
    // store), coalesced to ~1/sec while a turn streams and immediate the moment none is.
    // Unloaded sidebar stubs are meta-patched, never upserted whole.
    useDbPersist(DOMAIN_KANBAN_CHATS, conversations, anyRunning, saveChatConversationsLocal);
    // Receive cross-window writes (Phase 4 ②): fold in another window's changes,
    // skipping any conversation this window is actively streaming.
    useDomainSync(DOMAIN_KANBAN_CHATS, setConversations, {
        lazy: true,
        isLocallyHot: (id) => Boolean(runStatusById[id]),
    });

    const activeConversation = useMemo(
        () => conversations.find((conversation) => conversation.id === activeConversationId) ?? null,
        [conversations, activeConversationId],
    );

    const activeModel = activeConversation?.model ?? chat.modelName;

    const activeModelInfo = useMemo(
        () => chat.models.find((model) => model.name === activeModel),
        [chat.models, activeModel],
    );
    // Per-conversation model + reasoning effort. Each chat keeps its own; new/unset
    // chats fall back to the app-wide last-used default (chat.modelName) and the
    // app-wide default effort setting. Picking a model stamps the active chat AND
    // updates the default, so the NEXT new chat inherits the latest pick (existing
    // chats don't). Reasoning is always ON for thinking-capable models — the
    // effort selector picks the level (low/medium/high/max), never a Fast/Thinking
    // boolean toggle.
    const activeEffort = activeConversation?.thinkLevel
        ?? chat.defaultEffort
        ?? activeModelInfo?.thinkDefault;
    // Cloud (OpenRouter) models aren't in the local list — treat them as
    // thinking-capable so the effort selector renders for them.
    const thinkingSupported =
        (activeModelInfo?.capabilities?.includes('thinking') ?? false) || isCloudModelName(activeModel) || isCustomModelName(activeModel);
    // Effort levels the active thinking model accepts — derived from its family
    // via /api/show (see thinkLevelsFor). Empty for non-thinking models, so the
    // composer hides the effort selector. Cloud models get the full ladder.
    const effortLevels = useMemo<ThinkLevel[]>(
        () => (thinkingSupported ? (activeModelInfo?.thinkLevels ?? ['low', 'medium', 'high', 'max']) : []),
        [thinkingSupported, activeModelInfo],
    );
    // Tool-calling is gated on the model advertising the "tools" capability; when
    // it's missing we never send tools and the chat degrades to plain Q&A. Cloud
    // (OpenRouter) models aren't in the local list, so treat them as tool-capable.
    // BYOK (userkey::) models hit the same lookup gap (keyed by full id, stored
    // under bare name), so treat them as tool-capable too (OpenAI-compatible).
    const toolsSupported = (activeModelInfo?.capabilities?.includes('tools') ?? false) || isCloudModelName(activeModel) || isCustomModelName(activeModel);

    // Keep the active id pointing at a real conversation; fall back to the most
    // recent one (or none) when the active chat is deleted.
    useEffect(() => {
        if (activeConversationId && conversations.some((conversation) => conversation.id === activeConversationId)) {
            return;
        }
        setActiveConversationId(conversations[0]?.id ?? null);
    }, [activeConversationId, conversations]);

    // Keep at most one empty chat — the active one. A blank chat left behind when
    // switching away is dropped so it never lingers in the list. Lazy sidebar STUBS
    // are exempt: their messages array is empty because it lives in SQLite, not
    // because the chat is blank — pruning them would mass-delete every unopened chat.
    useEffect(() => {
        setConversations((prev) => {
            const pruned = prev.filter(
                (conversation) =>
                    conversation.messages.length > 0 ||
                    conversation.messagesLoaded === false ||
                    conversation.id === activeConversationId,
            );
            return pruned.length === prev.length ? prev : pruned;
        });
    }, [activeConversationId]);

    // ── Lazy loading ─────────────────────────────────────────────────────────
    // Latest conversations, readable synchronously inside ensureLoaded.
    const conversationsRef = useRef(conversations);
    useEffect(() => {
        conversationsRef.current = conversations;
    }, [conversations]);

    // Hydrate a stub conversation: fetch its messages from SQLite and merge them
    // into state. Returns the loaded messages so a caller about to run a turn can
    // use them WITHOUT waiting for the re-render (the setState is async).
    const ensureLoaded = useCallback(async (conversationId: string): Promise<ChatMessage[]> => {
        const current = conversationsRef.current.find((conversation) => conversation.id === conversationId);
        if (!current || current.messagesLoaded !== false) return current?.messages ?? [];
        const full = await loadFullItem<KanbanConversation>(DOMAIN_KANBAN_CHATS, conversationId);
        if (!full) {
            setConversations((prev) =>
                prev.map((conversation) =>
                    conversation.id === conversationId && conversation.messagesLoaded === false
                        ? { ...conversation, messagesLoaded: true }
                        : conversation,
                ),
            );
            return current.messages;
        }
        setConversations((prev) =>
            prev.map((conversation) =>
                conversation.id === conversationId && conversation.messagesLoaded === false
                    ? { ...conversation, messages: [...full.messages, ...conversation.messages], messagesLoaded: true }
                    : conversation,
            ),
        );
        return [...full.messages, ...current.messages];
    }, []);
    const ensureLoadedRef = useRef(ensureLoaded);
    ensureLoadedRef.current = ensureLoaded;

    // Opening a conversation loads its messages.
    useEffect(() => {
        if (activeConversationId) void ensureLoadedRef.current(activeConversationId);
    }, [activeConversationId]);

    // Look up the active model's context window so the gauge knows the limit.
    // Cached in ollama.ts, so this is one network call per model.
    useEffect(() => {
        if (!activeModel) {
            setActiveContextLength(null);
            return;
        }
        // Cloud/custom models resolve their window from the catalog and don't need
        // the daemon; only LOCAL models require Ollama online for /api/show.
        if (!contextIndependentOfOllama(activeModel) && chat.ollamaState !== 'online') {
            setActiveContextLength(null);
            return;
        }
        let cancelled = false;
        resolveModelContextLength(activeModel)
            .then((length) => {
                if (!cancelled) setActiveContextLength(length);
            })
            .catch(() => {
                if (!cancelled) setActiveContextLength(null);
            });
        return () => {
            cancelled = true;
        };
    }, [activeModel, chat.ollamaState]);

    // "@"-attached boards and files, serialized into one preamble. Folded into the
    // system message of every turn (see runTurn) and counted toward the gauge. Boards
    // are re-serialized from the live kanban.boards each time, so an "@"-attached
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

    // Live MCP tool definitions (the Connect app) — advertised alongside the
    // board tools, and repriced into the gauge when servers connect/drop.
    const mcpTools = useMcpTools();

    // Estimated size of the NEXT request: prices exactly what runTurn sends — the
    // system prompt + board snapshot + attachments, the AGED replayTurns tool
    // exchanges (never the short "⚙" display lines — see lib/context.ts), and the
    // advertised tool schemas. Also builds the per-category breakdown for the
    // clickable gauge popover. Recomputes when the board mutates (activeBoard
    // identity changes) so the gauge reflects what we send.
    const tokenUsage = useMemo(() => {
        const boardSnapshot = kanban.activeBoardId
            ? kanban.serializeBoardForContext(kanban.activeBoardId)
            : '';
        // Tools are advertised whenever the model supports them — even with no
        // board open — so the gauge must count the no-board hint buildSystemContent
        // adds in that case.
        const toolsEnabled = toolsSupported;
        // Mirror streamAssistantReply's tool assembly (full board toolset + ask +
        // client-side web tools for local models). Paid users get background web
        // search always on (no toggle needed).
        const isOpenRouter = isCloudModel(activeModel);
        const paidCloud = isPaidCloudUser(chat.cloudSignedIn, chat.cloudGate);
        const webToggleOn = chat.webSearchEnabled && (isOpenRouter || chat.webSearchAvailable);
        const webOn = toolsEnabled && (paidCloud || webToggleOn);
        const webBackground = paidCloud && !webToggleOn;
        const systemContent = buildSystemContent(chat.systemPrompt, boardSnapshot, toolsEnabled, contextPreamble, webOn, webBackground);
        const historyTurns = buildHistoryTurns(activeConversation?.messages ?? [], {
            ...AGE_DEFAULTS,
            forEstimate: true,
        });
        const tools = toolsEnabled
            ? [
                  ...filterKanbanTools(kanbanToolDefinitions, {
                      boardAttached: kanban.activeBoardId !== null,
                      fullBoardMode: true,
                  }),
                  ASK_QUESTION_TOOL,
                  END_CONVERSATION_TOOL,
                  ...mcpTools,
                  ...(webOn && !isOpenRouter ? webToolDefinitions : []),
              ]
            : undefined;
        const toolTokens = estimateToolDefTokens(tools);
        const boardTokens = estimateText(boardSnapshot);
        const attachTokens = estimateText(contextPreamble);
        const systemTurnTokens = estimateTurnTokens({ content: systemContent });
        const systemBaseTokens = Math.max(0, systemTurnTokens - boardTokens - attachTokens);
        // History exactly as the request replays it: compaction first, aging second.
        const compaction = activeConversation?.compaction;
        const resolved = resolveCompaction(activeConversation?.messages ?? [], compaction);
        const summaryTokens = resolved ? estimateCompactionTokens(compaction) : 0;
        const { messages: messageTokens, toolResults: toolResultTokens } = splitHistoryTokens(
            resolved ? historyTurns.slice(resolved.fromIndex) : historyTurns,
        );
        const breakdown: ContextCategory[] = [
            { key: 'system', label: 'System prompt', tokens: systemBaseTokens },
            { key: 'board', label: 'Board snapshot', tokens: boardTokens },
            { key: 'attachments', label: 'Attachments', tokens: attachTokens },
            { key: 'tools', label: 'Tool definitions', tokens: toolTokens },
            { key: 'summary', label: 'Compacted summary', tokens: summaryTokens },
            { key: 'messages', label: 'Messages', tokens: messageTokens },
            { key: 'toolResults', label: 'Tool results', tokens: toolResultTokens },
        ];
        return {
            used: systemTurnTokens + summaryTokens + messageTokens + toolResultTokens + toolTokens,
            limit: contextWindow(activeContextLength),
            breakdown,
        };
        // serializeBoardForContext reads from the store's boards; activeBoard tracks
        // those mutations, so depend on it to re-serialize when the board changes.
    }, [
        chat.systemPrompt,
        chat.webSearchEnabled,
        chat.webSearchAvailable,
        chat.cloudSignedIn,
        chat.cloudGate,
        kanban.activeBoardId,
        kanban.activeBoard,
        kanban.serializeBoardForContext,
        toolsSupported,
        activeModel,
        contextPreamble,
        mcpTools,
        activeConversation?.messages,
        activeConversation?.compaction,
        activeContextLength,
    ]);

    const updateConversation = useCallback(
        (conversationId: string, updater: (conversation: KanbanConversation) => KanbanConversation) => {
            setConversations((prev) =>
                prev.map((conversation) => (conversation.id === conversationId ? updater(conversation) : conversation)),
            );
        },
        [],
    );

    const patchMessage = useCallback(
        (conversationId: string, messageId: string, patch: Partial<ChatMessage>) => {
            updateConversation(conversationId, (conversation) => ({
                ...conversation,
                messages: conversation.messages.map((message) =>
                    message.id === messageId ? { ...message, ...patch } : message,
                ),
            }));
        },
        [updateConversation],
    );


    // Unread (green dot) bookkeeping — a rename/recency-neutral flag, so it doesn't
    // bump updatedAt.
    const markUnread = useCallback((conversationId: string) => {
        setConversations((prev) =>
            prev.map((conversation) =>
                conversation.id === conversationId && !conversation.unread
                    ? { ...conversation, unread: true }
                    : conversation,
            ),
        );
    }, []);
    const clearUnread = useCallback((conversationId: string) => {
        setConversations((prev) =>
            prev.map((conversation) =>
                conversation.id === conversationId && conversation.unread
                    ? { ...conversation, unread: false }
                    : conversation,
            ),
        );
    }, []);

    // ── Compaction (see lib/compaction.ts for the architecture) ─────────────────
    // In-flight guard per conversation — the background trigger and the pre-send
    // path share it so two summarizations never race for one chat.
    const compactingRef = useRef<Set<string>>(new Set());
    const [compactingById, setCompactingById] = useState<Record<string, boolean>>({});

    // Summarize the older part of a conversation into `conversation.compaction`.
    // `historyOverride` bounds what may be covered — the pre-send path passes the
    // turn's history so the in-flight user/assistant pair is never compacted; the
    // background path omits it and works off the stored transcript. Best-effort:
    // any failure returns false and leaves fitToContext's trimming as the backstop.
    const compactConversation = useCallback(
        async (conversationId: string, model: string, historyOverride?: ChatMessage[]): Promise<boolean> => {
            if (compactingRef.current.has(conversationId)) return false;
            const convo = conversationsRef.current.find((entry) => entry.id === conversationId);
            if (!convo || convo.messagesLoaded === false) return false;
            const source = historyOverride ?? convo.messages;
            const target = pickCompactionTarget(source, convo.compaction);
            if (!target) return false;
            compactingRef.current.add(conversationId);
            setCompactingById((prev) => ({ ...prev, [conversationId]: true }));
            try {
                const window = contextWindow(await resolveModelContextLength(model).catch(() => null));
                const fromIndex = resolveCompaction(source, convo.compaction)?.fromIndex ?? 0;
                const request = buildCompactionRequest(source, convo.compaction, fromIndex, target.upToIndex, window);
                let summary = '';
                for await (const chunk of streamChat({ model, messages: request, numCtx: window, appTag: 'kanban', keepAlive: '30m' })) {
                    if (chunk.content) summary += chunk.content;
                }
                summary = summary.trim();
                if (!summary) return false;
                const anchor = source[target.upToIndex];
                updateConversation(conversationId, (conversation) => ({
                    ...conversation,
                    compaction: {
                        summary,
                        upToMessageId: anchor.id,
                        messagesCompacted: target.upToIndex + 1,
                        createdAt: Date.now(),
                        model,
                    },
                }));
                return true;
            } catch {
                return false;
            } finally {
                compactingRef.current.delete(conversationId);
                setCompactingById((prev) => {
                    const { [conversationId]: _gone, ...rest } = prev;
                    void _gone;
                    return rest;
                });
            }
        },
        [updateConversation],
    );

    const createConversation = useCallback(
        (boardId: string | null = kanban.activeBoardId ?? null): KanbanConversation => ({
            id: createId(),
            title: 'New chat',
            // Chats belong to a project; bind to the board they were started against
            // so the library can nest them under it (see types.ts).
            boardId,
            messages: [],
            createdAt: Date.now(),
            updatedAt: Date.now(),
            // Initialize lastClickedAt to creation time so new conversations sort by
            // creation order until the user clicks them. This prevents agent activity
            // (which bumps updatedAt) from affecting the Recent sort order.
            lastClickedAt: Date.now(),
        }),
        [kanban.activeBoardId],
    );

    // ── Tool-calling loop ────────────────────────────────────────────────────────
    // One assistant turn: trim the request to the model's window and stream a
    // reply. When the model is tool-capable and emits tool calls, execute them
    // against the active board, append the results as `tool` turns, and re-stream
    // until the model answers with no further calls. Plain models (no tools) just
    // stream once — identical to the original single-pass behavior.
    const streamAssistantReply = useCallback(
        async (
            conversationId: string,
            assistantId: string,
            requestMessages: ChatTurn[],
            run: {
                model: string;
                think?: boolean | ThinkLevel;
                signal: AbortSignal;
                toolsEnabled: boolean;
                webSearch: boolean;
                boardId: string | null;
                // Estimated tokens of the advertised tool schemas — priced into the
                // pre-send budget check.
                toolTokens: number;
                // Called when the turn ends with the conversation near the window
                // (COMPACT_SOFT_FRACTION) — the engine kicks off a background compaction.
                onContextPressure?: (estimatedTokens: number, window: number) => void;
            },
        ): Promise<string[]> => {
            let acc = '';
            let thinking = '';
            let thinkingStart: number | null = null;
            let thinkingMs: number | undefined;
            // Ids of any projects the model created this turn (via create_project).
            let createdBoardIds: string[] = [];
            // Self-verification bookkeeping (see the normal-completion break below):
            //  • mutated  — a real, non-read tool call succeeded this turn.
            //  • sawGear  — the model emitted a "⚙" in its OWN text, i.e. it imitated
            //               a tool-result line instead of calling a tool (a confabulation
            //               tell; ⚙ never appears in genuine model prose).
            //  • verified — the one reconciliation pass has run (so it runs at most once).
            //  • finalProse — the model's closing answer, recorded for replayTurns.
            let mutated = false;
            let sawGear = false;
            let verified = false;
            let finalProse = '';
            // 🔴 The model's claims prose captured when the self-verification pass
            // fired. If the verify re-stream then ends in a bare "Verified." stub,
            // the stub guard restores this as the final answer (the model checked
            // it and confirmed — it IS the verified answer).
            let verifiedProse: string | undefined;

            const flush = () =>
                patchMessage(conversationId, assistantId, {
                    content: acc,
                    thinking: thinking || undefined,
                    thinkingMs,
                });

            try {
                // Size num_ctx to the trimmed request so Ollama allocates the right
                // window instead of silently dropping older tokens at its default.
                const modelContext = await resolveModelContextLength(run.model).catch(() => null);

                // Advertise tools whenever the model supports them. The executor is
                // store-level and can create/open a project mid-turn, so we don't
                // require one up front — it starts from run.boardId (which may be
                // null). Plain (non-tool) models skip this and stream once.
                const useTools = run.toolsEnabled;
                // Cloud models route through the web app proxy (see streamChat);
                // local Ollama models use the daemon. The web-search split keys off
                // this: cloud models use the x-chatoss-web-search header (server-
                // side search), local models use client-side web tools.
                const isOpenRouter = isCloudModel(run.model);
                // Advertise the board tools plus the cross-cutting ask_question tool
                // (handled here in the loop, not by the board executor).
                const tools = useTools
                    ? [
                          ...filterKanbanTools(kanbanToolDefinitions, { boardAttached: run.boardId !== null, fullBoardMode: true }),
                          ASK_QUESTION_TOOL,
                          // Safety termination tool — advertised in every tool-capable
                          // turn so the model can end + reset the chat on a safety
                          // violation (NSFW / companion / suicidal). See lib/safety.ts.
                          END_CONVERSATION_TOOL,
                          // Live tools from the user's connected MCP servers (the
                          // Connect app) — available in every ChatOSS app.
                          ...mcpToolDefinitions(),
                          // Tools published by installed .aip apps (answered live
                          // while the owning app is open).
                          ...appToolDefinitions(),
                          // Client-side web tools ONLY for local models (cloud uses
                          // the x-chatoss-web-search header / server-side tools).
                          ...(run.webSearch && !isOpenRouter ? webToolDefinitions : []),
                      ]
                    : undefined;
                // The advertised tool schemas ride on every request as prompt tokens —
                // price them into the trimming budget (see lib/context.ts invariant).
                const toolTokens = estimateToolDefTokens(tools);
                const executor = useTools ? createKanbanToolExecutor(kanban, run.boardId) : null;

                // Pause the turn on a clarifying question: show it as an amber block,
                // flip the conversation to 'awaiting', and wait for the user's reply
                // (delivered via runsRef[...].answer by the composer / a quick-reply
                // chip / Stop). Returns the answer, or null if the user stopped.
                const askUser = (question: string, options?: string[]): Promise<string | null> => {
                    patchMessage(conversationId, assistantId, {
                        pendingQuestion: question,
                        questionOptions: options,
                    });
                    setRunStatus(conversationId, 'awaiting');
                    return new Promise<string | null>((resolve) => {
                        const handle = runsRef.current.get(conversationId);
                        if (!handle) {
                            resolve(null);
                            return;
                        }
                        handle.answer = (answer) => {
                            handle.answer = undefined;
                            resolve(answer);
                        };
                    });
                };

                // Apply a plan_board call as a live checklist: resolve its steps, then
                // run them one at a time (running → done) so the board fills in visibly
                // and in a safe order, instead of the model firing add_column/add_card
                // all at once. Returns a summary to feed back to the model.
                const applyPlan = async (call: ToolCall): Promise<string> => {
                    if (!executor) return 'Error: tools are not available.';
                    const planned = executor.planBoard(call);
                    if (!planned.ok) {
                        // Surface like any other tool error so the model can recover.
                        acc += `${acc ? '\n\n' : ''}⚙ \`plan_board\` — ${planned.error}`;
                        flush();
                        return planned.error;
                    }

                    if (planned.steps.length === 0) {
                        // The board already matches the request — nothing to apply.
                        return `Already up to date on "${planned.boardName}" — no changes needed.`;
                    }

                    const steps: PlanStep[] = planned.steps.map((step) => ({ label: step.label, status: 'pending' }));
                    const writePlan = () =>
                        patchMessage(conversationId, assistantId, {
                            plan: { title: planned.title, steps: steps.map((step) => ({ ...step })) },
                        });
                    writePlan();

                    let done = 0;
                    for (let i = 0; i < planned.steps.length; i += 1) {
                        if (run.signal.aborted) break;
                        steps[i] = { ...steps[i], status: 'running' };
                        writePlan();
                        const result = executor.execute(planned.steps[i].call);
                        const failed = result.startsWith('Error');
                        steps[i] = { ...steps[i], status: failed ? 'error' : 'done' };
                        if (!failed) {
                            done += 1;
                            mutated = true;
                        }
                        writePlan();
                        // Brief pause so each step is visible landing, not all at once.
                        await new Promise((resolve) => setTimeout(resolve, 140));
                    }

                    const target = `"${planned.boardName}"`;
                    if (run.signal.aborted) {
                        return `Stopped after ${done} of ${planned.steps.length} plan steps on ${target}.`;
                    }
                    return `Applied the plan to ${target}: ${done} step${done === 1 ? '' : 's'} done.`;
                };

                // Working request list; each tool round appends the model's tool-call
                // turn plus our tool results, then we re-stream against the longer list.
                const messages: ChatTurn[] = [...requestMessages];
                // Everything appended past here is THIS turn's real exchange — captured
                // as replayTurns when the turn ends (see below).
                const turnStart = messages.length;

                // Cap rounds so a model that keeps calling tools can't loop forever.
                const MAX_TOOL_ROUNDS = 8;
                // Retry budget for transient mid-stream drops (the WKWebView "Load
                // failed" case). Per turn, shared across rounds.
                const MAX_STREAM_RETRIES = 2;
                let streamRetriesLeft = MAX_STREAM_RETRIES;
                // Empty-reply guard: a cloud model under load (or any model at a context
                // limit) can return a stream that completes with `done: true` but emits
                // NO content and NO tool calls — a "successful" empty answer. Without this
                // guard the turn ended silently ("thinks for a moment then ends") with an
                // empty assistant message and no error. Retry once with a nudge, then if
                // it stays empty surface a user-visible message so the turn doesn't end
                // blank. (Cloud hiccups mid-stream throw StreamInterruptedError and take
                // the retry path above; this is for the error-free-but-empty case.)
                const MAX_EMPTY_REPLIES = 1;
                let emptyReplyRetriesLeft = MAX_EMPTY_REPLIES;
                // Degenerate-stub guard (the "Verified." bug): after a corrective
                // re-stream (self-verification) the model can end the turn with only
                // a bare confirmation token instead of a real answer — the REAL
                // answer was discarded before the re-stream, so the stub becomes
                // the entire final reply. Retry once with a nudge; if it still only
                // confirms, drop the stub so the user never gets a one-word "answer".
                const MAX_STUB_REPLIES = 1;
                let stubReplyRetriesLeft = MAX_STUB_REPLIES;

                for (let round = 0; ; round += 1) {
                    const fitted = fitToContext(messages, modelContext, { toolTokens });

                    // Snapshot so a corrective retry can discard this round's
                    // abandoned output before re-streaming.
                    const accAtRoundStart = acc;
                    const thinkingAtRoundStart = thinking;

                    let roundThink: boolean | ThinkLevel | undefined = run.think;
                    let roundMessages = fitted.messages;
                    let roundContent = '';
                    let toolCalls: ToolCall[] = [];

                    for (;;) {
                        acc = accAtRoundStart;
                        thinking = thinkingAtRoundStart;
                        roundContent = '';
                        toolCalls = [];

                        const makeStream = (signal: AbortSignal) =>
                            streamChat(
                                {
                                    model: run.model,
                                    think: roundThink,
                                    numCtx: fitted.numCtx,
                                    messages: roundMessages,
                                    tools,
                                    // Keep a slow, large model resident so a multi-minute
                                    // turn doesn't trigger a cold reload mid-conversation.
                                    keepAlive: '30m',
                                    // Cloud models: tag the section + forward the
                                    // web-search flag (becomes x-chatoss-app /
                                    // x-chatoss-web-search headers). Local models
                                    // ignore both.
                                    appTag: 'kanban',
                                    webSearch: run.webSearch && isOpenRouter,
                                },
                                signal,
                            );

                        try {
                            const stream = makeStream(run.signal);
                            for await (const chunk of stream) {
                                if (chunk.thinking) {
                                    if (thinkingStart === null) thinkingStart = Date.now();
                                    // Same fix as the content accumulator below: a fresh
                                    // round's thinking picks up right where the round-start
                                    // snapshot left off, with no separator from a prior
                                    // round's trace unless we add one here.
                                    thinking += `${thinking === thinkingAtRoundStart && thinking ? '\n\n' : ''}${chunk.thinking}`;
                                }
                                if (chunk.content) {
                                    if (thinkingStart !== null && thinkingMs === undefined) {
                                        thinkingMs = Date.now() - thinkingStart;
                                    }
                                    // A new round's first chunk lands right after a prior
                                    // "⚙ tool — result" annotation with no separator at all —
                                    // without this, the prose runs into that line instead of
                                    // starting on its own line.
                                    acc += `${!roundContent && acc ? '\n\n' : ''}${chunk.content}`;
                                    roundContent += chunk.content;
                                }
                                if (chunk.toolCalls?.length) toolCalls.push(...chunk.toolCalls);
                                flush();
                            }
                            break; // round streamed cleanly
                        } catch (err) {
                            if (
                                err instanceof StreamInterruptedError &&
                                !err.preStream &&
                                streamRetriesLeft > 0 &&
                                !run.signal.aborted
                            ) {
                                // The stream dropped mid-response but Ollama is still up.
                                // Back off briefly and re-stream this round — the reset at
                                // the top of the loop discards the partial so nothing
                                // duplicates, and no tools have run yet this round.
                                streamRetriesLeft -= 1;
                                await new Promise((resolve) =>
                                    setTimeout(resolve, 400 * (MAX_STREAM_RETRIES - streamRetriesLeft)),
                                );
                                if (run.signal.aborted) throw err;
                                continue;
                            }
                            throw err; // AbortError / pre-stream / exhausted retries → outer catch
                        }
                    }

                    // A "⚙" in the model's OWN text means it wrote a tool-result line
                    // rather than calling the tool — a confabulation tell, since the
                    // glyph never occurs in genuine prose. Flag it for the self-check.
                    if (roundContent.includes('⚙')) sawGear = true;

                    // Empty-reply guard (see MAX_EMPTY_REPLIES). The stream finished
                    // without error but produced no answer text and no tool calls. This
                    // happens with cloud models under load / near the context window on
                    // long conversations: the daemon returns a `done: true` stream with
                    // zero tokens. Nudge once and re-stream; if it stays empty, end the
                    // turn with a visible message (so the user knows it failed instead
                    // of the conversation ending blank) rather than silently finishing.
                    if (roundContent.trim().length === 0 && toolCalls.length === 0) {
                        // 🔴 If the self-verification pass just ran and the model came
                        // back empty, its claims (still on screen in acc) stand — end
                        // the turn instead of appending an error note after them.
                        if (verified) {
                            if (verifiedProse && verifiedProse.trim().length > 0) {
                                finalProse = verifiedProse;
                            }
                            break;
                        }
                        if (emptyReplyRetriesLeft > 0 && !run.signal.aborted) {
                            emptyReplyRetriesLeft -= 1;
                            messages.push({
                                role: 'system',
                                content:
                                    'Your previous response was empty — you produced no text and made no tool calls. ' +
                                    'Respond now with your answer, or call a tool if you need to investigate first. ' +
                                    'Do not return an empty response.',
                            });
                            continue;
                        }
                        acc = `${acc ? `${acc}\n\n` : ''}_The model returned an empty response${
                            isCloudModelName(run.model)
                                ? ` — this cloud model may be overloaded or hitting a limit. Try sending again, or pick a different model from the model picker (cloud or local) and retry._`
                                : ` — try sending again._`
                        }`;
                        flush();
                        break;
                    }

                    // Plain model, or the model answered without calling tools → maybe done.
                    if (!executor || toolCalls.length === 0) {
                        // 🔴 Degenerate-stub guard (the "Verified." bug), tool-capable
                        // turns only — a plain conversational model may legitimately
                        // answer "Paris." to a question. After a
                        // self-verification pass the model can end the turn with
                        // ONLY a bare confirmation token ("Verified.") and no
                        // answer — the real answer was discarded before the
                        // corrective re-stream, so accepting the stub leaves the
                        // user with a one-word reply and nothing else. Retry once
                        // with a corrective nudge; if the model still only
                        // confirms, drop the stub (the transcript keeps the tool
                        // record, or shows a clear notice) instead of silently
                        // accepting it as the answer.
                        if (executor && isDegenerateStubReply(roundContent, verified)) {
                            const accWithoutStub = cutTrailingStub(acc, roundContent);
                            // 🔴 A "Verified."-style confirmation right after the
                            // SELF-VERIFICATION pass means the model checked its
                            // claims and nothing changed: the claims prose (still on
                            // screen in acc) IS the verified answer. Trim the stub
                            // and keep that answer; only the replay record needs the
                            // captured claims prose. No retry: the model already did
                            // its check.
                            if (verified && isVerifyStubReply(roundContent, true)) {
                                acc = accWithoutStub;
                                thinking = thinkingAtRoundStart;
                                if (acc.trim()) {
                                    // The verified claims are still on screen — no
                                    // notice here (one would say "no answer" right
                                    // after the real answer). The claims (captured as
                                    // verifiedProse) are the closing prose; the tool
                                    // exchange is already in replayTurns from messages.
                                    finalProse = verifiedProse && verifiedProse.trim().length > 0 ? verifiedProse : '';
                                } else {
                                    acc = `${acc ? `${acc}\n\n` : ''}${STUB_REPLY_NOTICE}`;
                                    finalProse = '';
                                }
                                flush();
                                break;
                            }
                            if (stubReplyRetriesLeft > 0 && !run.signal.aborted) {
                                stubReplyRetriesLeft -= 1;
                                acc = accWithoutStub;
                                thinking = thinkingAtRoundStart;
                                flush();
                                messages.push({ role: 'system', content: STUB_REPLY_NUDGE });
                                continue;
                            }
                            // Retry exhausted. A verification confirmation is never
                            // an answer — drop it so the transcript ends with the
                            // real tool record (or a clear notice), never a bare
                            // "Verified.". Any other single word (a factual terse
                            // reply) falls through and stays as the answer.
                            if (isVerifyStubReply(roundContent, verified)) {
                                const without = !roundContent.trim() ? accWithoutStub : cutTrailingStub(acc, roundContent);
                                acc = without;
                                // Never end the transcript on a bare tool trail:
                                // explain the cut when real work survives, state the
                                // drop outright when nothing remains. The notice is
                                // also the closing prose so replayTurns never records
                                // an empty (or tool-duplicating) final turn.
                                const droppedNotice = acc.trim() ? STUB_REPLY_TRIMMED_NOTICE : STUB_REPLY_NOTICE;
                                acc = `${acc}${acc ? '\n\n' : ''}${droppedNotice}`;
                                finalProse = droppedNotice;
                                roundContent = '';
                                flush();
                                break;
                            }
                        }
                        finalProse = roundContent;
                        // Self-verification: at most once per turn, if we suspect the
                        // model claimed a change it didn't make — it imitated a tool
                        // line (sawGear), or it asserted an action while nothing was
                        // actually mutated — hand it the board's REAL state and make it
                        // reconcile. It then calls tools to do what it only narrated, or
                        // confirms. Genuine tool turns (mutated, no ⚙) skip this, so the
                        // common path stays single-pass.
                        if (executor && !verified) {
                            const suspect = sawGear || (!mutated && makesBoardClaims(roundContent));
                            if (suspect) {
                                const board = executor.execute({ function: { name: 'get_board', arguments: {} } });
                                if (board.startsWith('# Kanban board')) {
                                    verified = true;
                                    const claims = stripToolAnnotations(roundContent) || 'that you changed the board';
                                    verifiedProse = claims;
                                    messages.push({ role: 'system', content: buildBoardVerifyPrompt(claims, board) });
                                    continue; // re-stream: the model now reconciles against the real board
                                }
                            }
                        }
                        break;
                    }

                    if (round >= MAX_TOOL_ROUNDS) {
                        acc += `${acc ? '\n\n' : ''}_Stopped after ${MAX_TOOL_ROUNDS} rounds of tool calls._`;
                        flush();
                        break;
                    }

                    // Echo the assistant's tool-call turn, then run each call and feed
                    // the results back as `tool` turns for the next round. Each action
                    // is also noted subtly in the transcript.
                    messages.push({ role: 'assistant', content: roundContent, tool_calls: toolCalls, thinking: thinking.slice(thinkingAtRoundStart.length) || undefined });
                    let endTurn = false;
                    for (const call of toolCalls) {
                        const toolName = call.function?.name ?? 'tool';
                        if (toolName === ASK_QUESTION_NAME) {
                            // Pause and wait for the user's answer (or Stop).
                            const { question, options } = parseAskQuestion(call.function?.arguments);
                            const q = question || 'Could you clarify what you’d like?';
                            const answer = await askUser(q, options);
                            setRunStatus(conversationId, 'running');
                            if (answer === null) {
                                // User stopped instead of answering — end the turn here.
                                patchMessage(conversationId, assistantId, {
                                    pendingQuestion: undefined,
                                    questionOptions: undefined,
                                });
                                messages.push({ role: 'tool', content: '(No answer — the user stopped.)', tool_name: toolName });
                                endTurn = true;
                                break;
                            }
                            // Fold the exchange into the visible reply, clear the amber
                            // block, and feed the answer back to the model.
                            acc += `${acc ? '\n\n' : ''}> **Question:** ${q}\n>\n> **You:** ${answer}`;
                            patchMessage(conversationId, assistantId, {
                                content: acc,
                                pendingQuestion: undefined,
                                questionOptions: undefined,
                            });
                            // When the user typed free text that doesn't match any offered
                            // option chip, it's a redirect/instruction — not an answer to
                            // the question. Frame it so the model treats it as a priority
                            // instruction, instead of a bare answer it might gloss over.
                            const isOptionChoice = options?.some(
                                (opt) => answer.trim().toLowerCase() === opt.trim().toLowerCase(),
                            );
                            const toolContent = isOptionChoice
                                ? answer
                                : `The user replied to your question with this instead of picking an option — treat it as their next instruction and follow it now, taking priority over the question you asked:\n"""\n${answer}\n"""\nIf the question you asked is still relevant, re-ask it AFTER handling this instruction.`;
                            messages.push({ role: 'tool', content: toolContent, tool_name: toolName });
                        } else if (toolName === END_CONVERSATION_NAME) {
                            // Safety termination: the model delivered its single
                            // response message (already streamed into `acc`) and
                            // called end_conversation. Feed back a final result
                            // telling it to stop, flush so the user can read the
                            // message, end the turn (NO further inference in this
                            // conversation), and schedule the automatic deletion +
                            // fresh restart after a short read window. There is no
                            // ongoing thread to jailbreak because the conversation
                            // is wiped (see SAFETY_GUIDELINES + lib/safety.ts).
                            messages.push({ role: 'tool', content: END_CONVERSATION_RESULT, tool_name: toolName });
                            flush();
                            endTurn = true;
                            scheduleEndConversation(() => resetConversationRef.current(conversationId));
                            break;
                        } else if (toolName === 'plan_board') {
                            // Runs the steps as a live checklist (message.plan); no ⚙ line.
                            const result = await applyPlan(call);
                            messages.push({ role: 'tool', content: capToolResult(result, toolName), tool_name: toolName });
                        } else if (run.webSearch && WEB_TOOL_NAMES.has(toolName)) {
                            // Live web search/fetch through the local daemon's proxy.
                            // Cloud (OpenRouter) models use server-side search via the
                            // x-chatoss-web-search header and the client tools aren't
                            // advertised to them — but if a cloud model still emits a
                            // web_search/web_fetch call (some providers inject the tool
                            // server-side and pass the call through), dispatch it here
                            // rather than erroring "unknown tool".
                            const outcome = await executeWebTool(call, run.signal);
                            messages.push({ role: 'tool', content: capToolResult(outcome.result, toolName), tool_name: toolName });
                            acc += `${acc ? '\n\n' : ''}⚙ \`${toolName}\` — ${outcome.note}`;
                            flush();
                        } else if (isMcpToolName(toolName)) {
                            // A tool from one of the user's connected MCP servers.
                            const outcome = await executeMcpToolCall(call);
                            messages.push({ role: 'tool', content: capToolResult(outcome.result, toolName), tool_name: toolName });
                            acc += `${acc ? '\n\n' : ''}⚙ \`${toolName}\` — ${outcome.note}`;
                            flush();
                        } else if (isAppToolName(toolName)) {
                            // A global tool published by an installed .aip app.
                            const result = await executeAppToolCall(toolName, JSON.stringify(call.function.arguments ?? {}));
                            messages.push({ role: 'tool', content: capToolResult(result, toolName), tool_name: toolName });
                            acc += `${acc ? '\n\n' : ''}⚙ \`${toolName}\``;
                            flush();
                        } else {
                            const result = executor.execute(call);
                            messages.push({ role: 'tool', content: capToolResult(result, toolName), tool_name: toolName });
                            // A read (get_board) doesn't change anything; any other tool
                            // that didn't error is a real mutation this turn.
                            if (toolName !== 'get_board' && !result.startsWith('Error')) mutated = true;
                            // get_board returns the whole board — the model needs it in
                            // its tool turn (pushed above), but don't dump it into the
                            // narrow transcript; just note that the agent read the board.
                            const note = toolName === 'get_board' ? 'read the current board' : result;
                            acc += `${acc ? '\n\n' : ''}⚙ \`${toolName}\` — ${note}`;
                            flush();
                        }
                    }
                    if (endTurn) break;
                }

                // Persist this turn's REAL exchange so the next turn replays the model's
                // true tool history (assistant tool_calls + tool results + closing prose)
                // instead of the "⚙ tool — result" display lines it would otherwise
                // imitate. System turns injected mid-turn (the self-check prompt) are
                // transient and dropped; assistant prose is de-annotated for the same
                // reason. Only set when tools actually ran — a plain answer needs no record.
                const turnTurns = messages
                    .slice(turnStart)
                    .filter((turn) => turn.role !== 'system')
                    .map((turn) =>
                        turn.role === 'assistant' ? { ...turn, content: stripToolAnnotations(turn.content) } : turn,
                    );
                if (turnTurns.length > 0) {
                    patchMessage(conversationId, assistantId, {
                        replayTurns: [...turnTurns, { role: 'assistant', content: stripToolAnnotations(finalProse) }],
                    });
                }

                // Report any projects created this turn so runTurn can place the chat.
                if (executor) createdBoardIds = executor.createdBoardIds;

                // Context pressure: the request this turn ended with (plus its own
                // exchange) approximates the NEXT send. Past the soft threshold, let
                // the engine compact in the background so the next turn starts small
                // — this is what keeps "context length exceeded" unreachable.
                const pressureWindow = contextWindow(modelContext);
                const nextEstimate = estimateConversationTokens(messages) + run.toolTokens;
                if (nextEstimate > pressureWindow * COMPACT_SOFT_FRACTION) {
                    run.onContextPressure?.(nextEstimate, pressureWindow);
                }
            } catch (err) {
                const error = err as Error;
                let message: string;
                if (error.name === 'AbortError') {
                    message = acc || '_Stopped._';
                } else if (err instanceof CloudProxyError) {
                    // Cloud proxy rejection (402/403/429/401) — surface the upgrade
                    // prompt instead of a generic Ollama error.
                    message = `${acc ? `${acc}\n\n` : ''}${cloudProxyErrorMarkdown(err)}`;
                } else if (err instanceof CustomChatError) {
                    // The user's OWN API-key provider failed (bad key, wrong Base URL,
                    // unknown model, provider error). Its message is already user-facing,
                    // and this is NOT the local Ollama daemon — so no `ollama serve` advice.
                    message = `${acc ? `${acc}\n\n` : ''}_${error.message}_`;
                } else if (err instanceof StreamInterruptedError && err.serverResponded) {
                    // Ollama itself reported the failure (e.g. a cloud model
                    // "temporarily overloaded") — show its message verbatim; the
                    // daemon is up, so no `ollama serve` advice. Cloud models can
                    // fail on their own, so nudge the user toward another model.
                    message = `${acc ? `${acc}\n\n` : ''}_${error.message}_${cloudModelErrorHint(run.model)}`;
                } else if (err instanceof StreamInterruptedError && !err.preStream) {
                    // Dropped mid-response (and retries were exhausted) — Ollama is up,
                    // so keep the partial reply and don't tell the user to start it.
                    message = `${acc ? `${acc}\n\n` : ''}_The connection to Ollama dropped mid-response (the model may have been busy too long). Your partial reply is above — try again; this is usually transient._\n\n_${error.message}_`;
                } else {
                    message = `${acc ? `${acc}\n\n` : ''}Could not reach Ollama. Start it with \`ollama serve\`, then try again.\n\n_${error.message}_`;
                }
                patchMessage(conversationId, assistantId, { content: message });
            }

            return createdBoardIds;
        },
        [patchMessage, kanban, setRunStatus],
    );

    // Append a user turn onto `history` and stream the assistant reply, with the
    // active board auto-attached to the system context.
    const runTurn = useCallback(
        async (conversationId: string, history: ChatMessage[], content: string, images?: string[], options?: TurnOptions) => {
            // Resolve model + reasoning: an edit-and-resend passes its own (see
            // editMessage); a normal send uses this chat's own model + reasoning.
            const model = options?.model ?? activeModel;
            noteModelUsed(model);
            const modelInfo = chat.models.find((entry) => entry.name === model);
            // Cloud (OpenRouter) models aren't in chat.models (they come from the
            // curated cloud catalog), so modelInfo is undefined for them. Treat
            // cloud models as tool- and thinking-capable. BYOK (userkey::) models
            // hit the same lookup gap (keyed by full id, stored under bare name).
            const isCloud = isCloudModelName(model);
            const isCustom = isCustomModelName(model);
            const modelThinkingSupported = (modelInfo?.capabilities?.includes('thinking') ?? false) || isCloud || isCustom;
            // Reasoning is always ON for thinking-capable models — send the effort
            // level (never a boolean toggle / never false). The level comes from the
            // conversation's stored choice or the app-wide default effort.
            const useThinking = modelThinkingSupported
                ? (options?.think ?? activeEffort)
                : undefined;
            // Gate tools on the model's capability only. No board is required: the
            // executor can create or open one mid-turn, so a blank state can still
            // be driven by chat ("make a project called X").
            const boardId = kanban.activeBoardId ?? null;
            const toolsEnabled = (modelInfo?.capabilities?.includes('tools') ?? false) || isCloud || isCustom;
            // Whether this chat had no messages before this turn — decides where the
            // chat lands if the model creates a project (see after the stream).
            const startedEmpty = history.length === 0;

            const userMessage: ChatMessage = {
                id: createId(),
                role: 'user',
                content,
                ...(images?.length ? { images } : {}),
                timestamp: Date.now(),
            };
            const assistantMessage: ChatMessage = {
                id: createId(),
                role: 'assistant',
                content: '',
                model,
                timestamp: Date.now(),
            };

            updateConversation(conversationId, (conversation) => ({
                ...conversation,
                title: history.length === 0 ? createTitle(content) : conversation.title,
                // Lock in the model/reasoning actually used, so this chat stays
                // independent even if the app-wide default changes later.
                model,
                ...(useThinking !== undefined ? { think: true, thinkLevel: useThinking } : {}),
                updatedAt: Date.now(),
                // Stamped ONCE per turn (see the Code engine's runTurn for why —
                // per-tool-call bumps churned the sidebar under parallel agents).
                lastToolRunAt: Date.now(),
                messages: [...history, userMessage, assistantMessage],
                // Hygiene: an edit-and-resend hands runTurn a SLICED history — if the
                // compaction's anchor message was discarded with the tail, drop the
                // stale summary (it covers messages that no longer exist). Request
                // builds already ignore an unresolvable compaction; this just keeps
                // the stored state honest.
                compaction:
                    conversation.compaction &&
                    history.some((message) => message.id === conversation.compaction?.upToMessageId)
                        ? conversation.compaction
                        : undefined,
            }));
            setRunStatus(conversationId, 'running');

            const controller = new AbortController();
            runsRef.current.set(conversationId, { abort: controller });

            try {
                // Any URL in the user's message gets fetched and folded into context
                // (curl via the desktop bridge — not blocked by the webview's CORS).
                const urls = extractUrls(content);
                let urlPreamble = '';
                if (urls.length) {
                    const fetched = await fetchUrls(urls);
                    urlPreamble = buildUrlPreamble(fetched);
                    patchMessage(conversationId, assistantMessage.id, {
                        fetchedUrls: fetched.map((page) => ({ url: page.url, ok: page.ok })),
                    });
                }
                // "@"-attached context plus any fetched pages, passed as one preamble.
                const fullContextPreamble = [contextPreamble, urlPreamble].filter(Boolean).join('\n\n');

                // Auto-attach the active board so the model always sees the current
                // board, even if the conversation was started against another one.
                const boardSnapshot = boardId ? kanban.serializeBoardForContext(boardId) : '';
                // Web search SPLITS by model type (see App.tsx / useChat for
                // the full rationale): local models use client-side web tools via
                // the daemon; cloud models use the x-chatoss-web-search header.
                const isOpenRouter = isCloudModel(model);
                const paidCloud = isPaidCloudUser(chat.cloudSignedIn, chat.cloudGate);
                const webToggleOn = chat.webSearchEnabled && (isOpenRouter || chat.webSearchAvailable);
                const webSearch = toolsEnabled && (paidCloud || webToggleOn);
                const webBackground = paidCloud && !webToggleOn;
                // Whether the model driving THIS turn can see images. A text-only
                // model must not be sent pixel data — Ollama errors on some runners —
                // so we strip images from the request and tell the model to proceed
                // from context. MLX models keep their images and are sent anyway:
                // Ollama's MLX runner may not process images (a reported bug), but it
                // may be fixed in the future, so we don't strip the pixels for MLX.
                const modelClaimsVision = modelSupportsCapability(
                    model,
                    'vision',
                    chat.models,
                    chat.cloudCapabilityModels ?? chat.cloudModels,
                );
                const turnVisionSupported = modelClaimsVision;
                const turnModelContext = await resolveModelContextLength(model).catch(() => null);
                // The tool schemas the next turn will advertise (mirrors
                // streamAssistantReply's assembly). Priced into the pre-send budget
                // check and the onContextPressure estimate.
                const turnTools = toolsEnabled
                    ? [
                          ...filterKanbanTools(kanbanToolDefinitions, { boardAttached: boardId !== null, fullBoardMode: true }),
                          ASK_QUESTION_TOOL,
                          END_CONVERSATION_TOOL,
                          ...mcpToolDefinitions(),
                          ...appToolDefinitions(),
                          ...(webSearch && !isOpenRouter ? webToolDefinitions : []),
                      ]
                    : undefined;
                const toolTokens = estimateToolDefTokens(turnTools);

                // Build the request the way the gauge prices it: the compaction summary
                // (inside the system message, where trimming can't drop it) replaces the
                // messages it covers; older tool exchanges replay AGED. Rebuildable so a
                // pre-send compaction can shrink it before the first round.
                const buildRequest = (): ChatTurn[] => {
                    const compaction = conversationsRef.current.find((entry) => entry.id === conversationId)?.compaction;
                    const resolved = resolveCompaction(history, compaction);
                    const summaryBlock = resolved && compaction ? compactionSummaryBlock(compaction.summary) : '';
                    const replayed = resolved ? history.slice(resolved.fromIndex) : history;
                    const systemContent = buildSystemContent(chat.systemPrompt, boardSnapshot, toolsEnabled, fullContextPreamble, webSearch, webBackground);
                    const requestMessages: ChatTurn[] = [
                        {
                            role: 'system',
                            content: summaryBlock ? `${systemContent}\n\n${summaryBlock}` : systemContent,
                        },
                        // Replays each assistant turn's real tool exchange (replayTurns) rather
                        // than its annotated content, so the model never re-reads — and learns
                        // to imitate — the "⚙ tool — result" display lines. See lib/history.ts.
                        // AGE_DEFAULTS elides bulky stale tool results in older messages.
                        ...buildHistoryTurns(replayed, AGE_DEFAULTS),
                        {
                            role: 'user',
                            content,
                            ...(images?.length ? { images: images.map(dataUrlToBase64) } : {}),
                        },
                    ];
                    // Strip image data when the active model can't see it, and append a
                    // system note so the model tells the user it can't view the images but
                    // continues from the text context (instead of erroring or refusing).
                    return !turnVisionSupported && requestHasImages(requestMessages)
                        ? stripImagesFromTurns(requestMessages).map((message, index) =>
                              index === 0 && message.role === 'system'
                                  ? { ...message, content: `${message.content}\n\n${TEXT_MODEL_IMAGE_NOTICE}` }
                                  : message,
                          )
                        : requestMessages;
                };
                let finalRequestMessages: ChatTurn[] = buildRequest();

                // Pre-send guard: if even the compacted + aged request overflows the
                // budget, summarize the older history NOW (blocking, same model) and
                // rebuild — fitToContext would otherwise silently DROP whole turns.
                // Failure falls through to trimming; the send itself never fails here.
                if (
                    estimateConversationTokens(finalRequestMessages) >
                    requestBudget(contextWindow(turnModelContext), toolTokens)
                ) {
                    const compacted = await compactConversation(conversationId, model, history);
                    if (compacted) finalRequestMessages = buildRequest();
                }
                const createdProjects = await streamAssistantReply(
                    conversationId,
                    assistantMessage.id,
                    finalRequestMessages,
                    {
                        model,
                        think: useThinking,
                        signal: controller.signal,
                        toolsEnabled,
                        webSearch,
                        boardId,
                        toolTokens,
                        // Near the window at turn end → summarize older history in the
                        // background so the NEXT turn starts small. Fire-and-forget; the
                        // in-flight guard dedupes overlapping triggers.
                        onContextPressure: () => {
                            void compactConversation(conversationId, model);
                        },
                    },
                );

                // If the model spun up a new project this turn, decide where this chat
                // belongs. A chat that began empty existed only to create the project,
                // so move it in; an ongoing chat is left intact and a fresh empty chat
                // opens in the new project instead. createBoard already made the new
                // project the active board.
                if (createdProjects.length > 0) {
                    const newProjectId = createdProjects[createdProjects.length - 1];
                    if (startedEmpty) {
                        updateConversation(conversationId, (conversation) => ({
                            ...conversation,
                            boardId: newProjectId,
                        }));
                    } else {
                        const fresh = createConversation(newProjectId);
                        setConversations((prev) => [fresh, ...prev]);
                        setActiveConversationId(fresh.id);
                    }
                }
            } finally {
                // 🔴 Turn teardown (runs for BOTH the success path and the catch —
                // runTurn's own try/catch was removed; streamAssistantReply renders
                // provider failures itself and this finally now owns the cleanup):
                // delete our runsRef entry ONLY if it's still ours (a sendQueuedNow
                // redirect starts a newer turn whose controller replaced ours —
                // a blind delete would break that turn's Stop + leak its status),
                // clear the status, mark unread, and drain the messages queued
                // mid-turn. Mirrors the Code engine's runTurn finally.
                const currentRunEntry = runsRef.current.get(conversationId);
                const ownedRunEntry = currentRunEntry?.abort === controller;
                if (ownedRunEntry) runsRef.current.delete(conversationId);
                setRunStatus(conversationId, null);
                // If the user isn't looking at this chat when it finishes, light its
                // sidebar dot green (unread) until they open it.
                const viewing = sectionRef.current === 'kanban' && activeIdRef.current === conversationId;
                if (!viewing) markUnread(conversationId);
                // 🔴 Drain the messages the user queued while THIS turn ran (see
                // send's queue branch): they combine into ONE follow-up turn,
                // exactly like the Code engine's finally-drain, so the agent sees
                // them together as one batch. An errored or stopped turn still
                // honors what the user submitted. Skipped when a newer turn
                // already replaced ours (the redirect above).
                if (ownedRunEntry) {
                    const queue = queuedRef.current[conversationId] ?? [];
                    if (queue.length > 0) {
                        setQueuedById((prev) => ({ ...prev, [conversationId]: [] }));
                        queuedRef.current = { ...queuedRef.current, [conversationId]: [] };
                        const drained = drainQueuedContent(queue);
                        void runTurnRef.current?.(
                            conversationId,
                            conversationsRef.current.find((c) => c.id === conversationId)?.messages ?? [],
                            drained.content,
                            drained.images,
                        );
                    }
                }
            }
        },
        [
            activeModel,
            activeEffort,
            chat.models,
            chat.cloudModels,
            chat.cloudCapabilityModels,
            chat.systemPrompt,
            chat.webSearchEnabled,
            chat.webSearchAvailable,
            kanban.activeBoardId,
            kanban.serializeBoardForContext,
            contextPreamble,
            compactConversation,
            streamAssistantReply,
            updateConversation,
            patchMessage,
            createConversation,
            setRunStatus,
            markUnread,
        ],
    );
    // Publish the latest runTurn on the ref declared above. Read by a finished
    // turn's finally (to drain the mid-turn queue) without a stale closure —
    // the same publish pattern the Code engine uses for its queue drain.
    runTurnRef.current = runTurn;

    const send = useCallback(
        async (raw: string, images?: string[]) => {
            const content = raw.trim();
            if (!content && !images?.length) return;
            // A conversation paused on a question takes this as the answer instead of
            // starting a new turn (the answer also lands as a normal user message).
            // Only when a live answer handler exists — a stale 'awaiting' mid-teardown
            // (e.g. right after Stop) falls through to the normal send below rather
            // than swallowing the message.
            if (activeConversation && runStatusById[activeConversation.id] === 'awaiting') {
                const handle = runsRef.current.get(activeConversation.id);
                if (handle?.answer) {
                    handle.answer(content);
                    return;
                }
            }
            // 🔴 Mid-turn sends are QUEUED, never dropped. The old bare `return`
            // here silently swallowed anything the user submitted while a turn was
            // running (the 2026-08-31 "message sent mid-turn is silently lost"
            // incident class) — composer cleared, nothing persisted, nothing
            // delivered. Now: the message joins the queue, renders in the pane's
            // queued strip (visible immediately), and the live turn's finally
            // drains it as ONE follow-up turn. classifyMidTurnSend (midTurnSend.ts)
            // is the shared contract so every engine behaves identically; a bare
            // return is unrepresentable.
            if (activeConversation && runsRef.current.has(activeConversation.id)) {
                queueMessage(activeConversation.id, content, images);
                return;
            }

            // Reuse the active conversation, or spin up a fresh one (e.g. the very
            // first message, or after deleting the last chat). A chat started from
            // the blank state with no project open stays unbound (boardId null) and
            // shows under "No project"; the model can still create one via tools.
            let conversation = activeConversation;
            if (!conversation) {
                conversation = createConversation();
                setConversations((prev) => [conversation as KanbanConversation, ...prev]);
                setActiveConversationId(conversation.id);
            }
            // Backstop against building history off a lazy stub (runTurn REPLACES
            // messages with history + the new turn) — normally already hydrated by
            // the activation effect.
            const history = await ensureLoaded(conversation.id);
            await runTurn(conversation.id, history, content, images);
        },
        [activeConversation, createConversation, ensureLoaded, queueMessage, runStatusById, runTurn],
    );

    // Edit a previous user message and resend from there: truncate the conversation
    // to just before that message, then run a fresh turn with the new text — every
    // later message is dropped. Mirrors App.tsx's handleEditMessage so both chats
    // rewind identically.
    const editMessage = useCallback(
        async (messageId: string, raw: string, options?: TurnOptions, images?: string[]) => {
            const content = raw.trim();
            if ((!content && !images?.length) || !activeConversation || runsRef.current.has(activeConversation.id))
                return;
            const messages = await ensureLoaded(activeConversation.id);
            const index = messages.findIndex((message) => message.id === messageId);
            if (index < 0) return;
            const history = messages.slice(0, index);
            await runTurn(activeConversation.id, history, content, images, options);
        },
        [activeConversation, ensureLoaded, runTurn],
    );

    // "@" context handlers — mirror App.tsx's. Boards dedupe by id; files by name +
    // content. Both persist across turns so follow-ups keep them; New chat clears.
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
    // Attach another code project: add the root, then build its file-tree preamble
    // async and cache it. Detaching drops both the root and its cached preamble.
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

    // Stop one conversation's turn (defaults to the active chat). If it's paused on
    // a question, unblock the loop with a null answer first, then abort the stream.
    const stop = useCallback((id?: string) => {
        // Tolerate being used directly as an onClick handler (where the arg is an
        // event, not an id) — only a real string id overrides the active chat.
        const target = (typeof id === 'string' ? id : undefined) ?? activeIdRef.current;
        if (!target) return;
        const run = runsRef.current.get(target);
        run?.answer?.(null);
        run?.abort.abort();
    }, []);

    // Remove a single queued message (the × on a queued chip). The queue is keyed
    // per conversation but ids are unique, so scan all conversations (same approach
    // as the Code engine's cancelQueued).
    const cancelQueued = useCallback((queuedId: string) => {
        setQueuedById((prev) => {
            const next: Record<string, QueuedMidTurnMessage[]> = {};
            for (const [convoId, list] of Object.entries(prev)) {
                next[convoId] = list.filter((message) => message.id !== queuedId);
            }
            queuedRef.current = next;
            return next;
        });
    }, []);

    // Jump a queued message to the front: abort the current response (the same
    // mechanism as stop), clear the WHOLE queue for that conversation (a deliberate
    // redirect, not a natural finish — and it closes the race where the aborted
    // turn's teardown would drain the remaining queue into a third concurrent
    // turn), then send THIS message immediately as the next turn. Mirrors the Code
    // engine's sendQueuedNow.
    const sendQueuedNow = useCallback(
        async (queuedId: string) => {
            let targetConvoId: string | null = null;
            let targetMessage: QueuedMidTurnMessage | null = null;
            for (const [convoId, list] of Object.entries(queuedRef.current)) {
                const found = list.find((message) => message.id === queuedId);
                if (found) {
                    targetConvoId = convoId;
                    targetMessage = found;
                    break;
                }
            }
            if (!targetConvoId || !targetMessage) return;

            // Abort the in-flight turn — mirrors stop.
            const run = runsRef.current.get(targetConvoId);
            run?.answer?.(null);
            run?.abort.abort();

            // Clear the entire queue for this conversation (see the comment above).
            setQueuedById((prev) => {
                const next = { ...prev, [targetConvoId]: [] };
                queuedRef.current = next;
                return next;
            });

            // Send the jumped message now — a normal fresh turn over the loaded
            // transcript (runTurn appends the user bubble + streams the reply).
            const history = await ensureLoaded(targetConvoId);
            await runTurn(targetConvoId, history, targetMessage.content, targetMessage.images);
        },
        [ensureLoaded, runTurn],
    );

    // "New chat" always lands in a project. With an explicit boardId (opening a
    // project from the library) use that project; otherwise prefer the open one,
    // then fall back to the most recently touched project, or create a fresh
    // "Untitled project" when there are none at all — so a chat is never stranded.
    const newChat = useCallback((targetBoardId?: string): string => {
        // A fresh chat starts with no "@"-attached context.
        setAttachedBoards([]);
        setAttachedFiles([]);
        setAttachedProjectRoots([]);
        setProjectPreambles({});

        const boardExists = (id: string | null): id is string =>
            !!id && kanban.boards.some((board) => board.id === id);

        let boardId: string;
        if (targetBoardId && boardExists(targetBoardId)) {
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

        // Sitting on an unused chat — rebind it to the chosen project instead of
        // stacking blank chats. (A lazy stub is NOT empty — not loaded yet.)
        if (activeConversation && activeConversation.messagesLoaded !== false && activeConversation.messages.length === 0) {
            if (activeConversation.boardId !== boardId) {
                updateConversation(activeConversation.id, (conversation) => ({ ...conversation, boardId }));
            }
            return boardId;
        }

        const conversation = createConversation(boardId);
        setConversations((prev) => [conversation, ...prev]);
        setActiveConversationId(conversation.id);
        return boardId;
    }, [activeConversation, kanban, createConversation, updateConversation]);

    const deleteConversation = useCallback((id: string) => {
        setConversations((prev) => prev.filter((conversation) => conversation.id !== id));
        // The active-id guard effect re-points to the most recent chat if needed.
    }, []);

    // Wire the safety reset (delete + fresh start) into the ref that
    // streamAssistantReply reads, so the tool loop can trigger it without a
    // forward reference to newChat/deleteConversation. newChat lands the fresh
    // chat in the active/recent project; if the list is now empty it still
    // creates one so the user is never left with no chat.
    useEffect(() => {
        resetConversationRef.current = (id: string) => {
            deleteConversation(id);
            newChat();
        };
    }, [deleteConversation, newChat]);

    const renameConversation = useCallback((id: string, name: string) => {
        const trimmed = name.trim();
        // A rename shouldn't bump recency, so leave updatedAt untouched.
        setConversations((prev) =>
            prev.map((conversation) =>
                conversation.id === id ? { ...conversation, title: trimmed || conversation.title } : conversation,
            ),
        );
    }, []);

    const moveConversationToBoard = useCallback(
        (conversationId: string, boardId: string | null) => {
            const target = conversations.find((conversation) => conversation.id === conversationId);
            // No-op when it's already there (treat undefined boardId as null).
            if (!target || (target.boardId ?? null) === (boardId ?? null)) return;
            // Bump recency so the chat surfaces at the top of its new project.
            updateConversation(conversationId, (conversation) => ({
                ...conversation,
                boardId,
                updatedAt: Date.now(),
            }));
            // When moving the chat you're viewing, follow it: switch the board pane to
            // the new project and drop any "@" context so the old board doesn't carry
            // over. The auto-attached context tracks the active board, so this makes
            // the conversation's metadata context the new project's board.
            if (conversationId === activeConversationId) {
                if (boardId) kanban.setActiveBoardId(boardId);
                setAttachedBoards([]);
                setAttachedFiles([]);
                setAttachedProjectRoots([]);
                setProjectPreambles({});
            }
        },
        [conversations, activeConversationId, updateConversation, kanban],
    );

    // Pick a model for the chat on screen: stamp it so the choice is independent of
    // other chats, and update the app-wide default so new chats inherit it.
    const setModelName = useCallback(
        (model: string) => {
            if (activeConversationId) {
                updateConversation(activeConversationId, (conversation) => ({ ...conversation, model }));
            }
            chat.onModelChange(model);
        },
        [activeConversationId, updateConversation, chat],
    );

    // Pick an effort level for the chat on screen: stamp it so the choice is
    // independent of other chats. The effort selector drives this; reasoning is
    // always on for thinking-capable models — this only changes the effort level.
    const setEffort = useCallback(
        (level: ThinkLevel) => {
            if (activeConversationId) {
                updateConversation(activeConversationId, (conversation) => ({
                    ...conversation,
                    think: true,
                    thinkLevel: level,
                }));
            }
        },
        [activeConversationId, updateConversation],
    );

    // Status of the chat currently on screen, derived from the per-conversation map.
    const activeRunStatus = activeConversationId ? runStatusById[activeConversationId] : undefined;
    // Kept named isStreaming for the composer/transcript, which care about the active
    // chat only (show Stop, disable Send, render the typing indicator on its last msg).
    const isStreaming = activeRunStatus === 'running';
    const isActiveAwaiting = activeRunStatus === 'awaiting';

    // Deliver the user's answer to a turn paused on ask_question (active chat).
    const answerActive = useCallback((answer: string) => {
        const id = activeIdRef.current;
        if (!id) return;
        const handle = runsRef.current.get(id);
        if (handle) {
            handle.answer?.(answer);
            return;
        }
        // No local run — this is a remote run mirrored from another window.
        // Forward the answer over the cross-window bus to its owner.
        if (remoteRunRef.current.has(id)) {
            emitQuestionAnswered(id, answer);
        }
    }, []);

    // Opening a chat clears its unread (green) flag and stamps lastClickedAt —
    // the ONLY input to Recent sorting (never bumped by agent activity).
    const selectConversation = useCallback(
        (id: string | null) => {
            setActiveConversationId(id);
            if (id) {
                clearUnread(id);
                setConversations((prev) =>
                    prev.map((conversation) =>
                        conversation.id === id
                            ? { ...conversation, lastClickedAt: Date.now() }
                            : conversation,
                    ),
                );
            }
        },
        [clearUnread],
    );

    return {
        conversations,
        activeConversationId,
        activeConversation,
        isStreaming,
        isActiveAwaiting,
        runStatusById,
        tokenUsage,
        isCompacting: activeConversationId ? Boolean(compactingById[activeConversationId]) : false,
        modelName: activeModel,
        setModelName,
        effort: activeEffort,
        effortLevels,
        thinkingSupported,
        setEffort,
        setActiveConversationId: selectConversation,
        newChat,
        deleteConversation,
        renameConversation,
        moveConversationToBoard,
        markUnread,
        attachedBoards,
        attachedFiles,
        attachBoard,
        removeBoard,
        attachFile,
        removeFile,
        attachedProjectRoots,
        attachProject,
        detachProject,
        send,
        editMessage,
        answerActive,
        stop,
        queuedMessages: activeConversationId ? queuedById[activeConversationId] ?? [] : [],
        queuedById,
        cancelQueued,
        sendQueuedNow,
    };
}
