// The Connect chat engine: the AI assistant that lives in the Connect app and
// helps the user manage MCP server connections. A near-clone of the Models
// engine (useModelsChat.ts — read useKanbanChat.ts for the deep rationale);
// same Codex-style tool loop, retry machinery, and the two honesty
// invariants (replay the REAL tool exchange via replayTurns, never the "⚙"
// display lines; a once-per-turn self-verification pass when prose claims a
// connection change nothing mutated).
//
// What's different from Models:
//   • context = the MCP CONNECTIONS list (serializeServers) instead of the
//     model picker, attached fresh every turn
//   • tools = lib/connectTools.ts (list/enable/disable/reconnect/test/remove/
//     add-custom) — an ASYNC executor (connects are network calls) — PLUS the
//     live MCP tools themselves (lib/mcpRuntime.ts), so the agent can exercise
//     what the user just connected
//   • conversations persist under their own SQLite domain (connect_chats)
//
// The engine is instantiated ONCE in App.tsx (like every other engine) so a
// running turn survives switching sections.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessage } from '../components/ChatPanel';
import type { AppSection } from '../components/SectionSwitcher';
import type { KanbanChatProps } from '../kanban/KanbanSection';
import { DOMAIN_CONNECT_CHATS, getPreloadedContent, loadFullItem, type LazyLoadable } from '../lib/db';
import {
    StreamInterruptedError,
    streamChat,
    cloudModelErrorHint,
    isCloudModelName,
    type ChatTurn,
    type ThinkLevel,
    type ToolCall,
} from '../lib/ollama';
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
    buildServersVerifyPrompt,
    CONNECT_AGENT_PREAMBLE,
    CONNECT_TOOLS_HINT,
    connectToolDefinitions,
    createConnectToolExecutor,
    makesServerClaims,
    serializeServers,
} from '../lib/connectTools';
import { executeMcpToolCall, isMcpToolName, mcpToolDefinitions, useMcpTools } from '../lib/mcpRuntime';
import { appToolDefinitions, executeAppToolCall, isAppToolName } from '../lib/globalToolsStore';
import { TRUTHFUL_REPORTING_HINT } from '../lib/kanbanTools';
import { cutTrailingStub, isDegenerateStubReply, isVerifyStubReply, STUB_REPLY_NUDGE, STUB_REPLY_NOTICE, STUB_REPLY_TRIMMED_NOTICE } from '../lib/outputGuard';
import { ASK_QUESTION_HINT, ASK_QUESTION_NAME, ASK_QUESTION_TOOL, parseAskQuestion } from '../lib/askQuestion';
import { END_CONVERSATION_NAME, END_CONVERSATION_RESULT, END_CONVERSATION_TOOL, scheduleEndConversation } from '../lib/safety';
import { executeWebTool, WEB_SEARCH_HINT, WEB_SEARCH_HINT_BACKGROUND, WEB_TOOL_NAMES, webToolDefinitions } from '../lib/webTools';
import { CloudProxyError, cloudProxyErrorMarkdown, isPaidCloudUser } from '../lib/cloud';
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
    type ConversationCompaction,
} from '../lib/compaction';
import { modelSupportsCapability } from '../lib/modelCapabilities';
import { useDbPersist } from '../lib/useDbPersist';
import { useDomainSync } from '../lib/useDomainSync';
import { buildUrlPreamble, extractUrls, fetchUrls } from '../lib/web';
import { SYSTEM_PROMPT_SUFFIX, SAFETY_GUIDELINES } from '../lib/systemPrompt';
import { dataUrlToBase64 } from '../lib/images';
import { emitQuestionAnswered, useQuestionAnswerListener, useRemoteRunStatus } from '../lib/runStatusSync';
import { drainQueuedContent, type QueuedMidTurnMessage } from '../code/midTurnSend';

const createId = (): string => `${Date.now()}-${Math.random().toString(16).slice(2)}`;

const createTitle = (text: string): string => {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return 'New chat';
    return clean.length > 48 ? `${clean.slice(0, 45)}...` : clean;
};

// ── Conversations + persistence ──────────────────────────────────────────────

export interface ConnectConversation extends LazyLoadable {
    id: string;
    title: string;
    messages: ChatMessage[];
    // Per-conversation model + reasoning (absent → the app-wide default).
    model?: string;
    think?: boolean;
    thinkLevel?: ThinkLevel;
    unread?: boolean;
    createdAt: number;
    updatedAt: number;
    lastToolRunAt?: number;
    // Stamps the last time the USER clicked this conversation in the sidebar —
    // the ONLY input to Recent sorting (never bumped by agent activity). When the
    // user clicks a chat, this is set to Date.now(); sorts fall back to updatedAt
    // for never-clicked/legacy chats.
    lastClickedAt?: number;
    // Durable summary of older messages (lib/compaction.ts): requests replace the
    // messages it covers with the summary block so long chats never overflow the
    // context window. The stored transcript itself is never mutated. Resolved by
    // anchor-message id at request build — an edit/rewind that discards the anchor
    // makes it inert until a background pass rebuilds it.
    compaction?: ConversationCompaction;
}

const CHATS_LS_KEY = 'chatoss.connect.chats.v1';

const loadConnectChats = (): ConnectConversation[] => {
    const preloaded = getPreloadedContent(DOMAIN_CONNECT_CHATS);
    if (preloaded) return preloaded as ConnectConversation[];
    try {
        const stored = localStorage.getItem(CHATS_LS_KEY);
        const parsed = stored ? (JSON.parse(stored) as ConnectConversation[]) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
};

const saveConnectChatsLocal = (chats: readonly ConnectConversation[]): void => {
    try {
        localStorage.setItem(CHATS_LS_KEY, JSON.stringify(chats));
    } catch {
        // browser-preview fallback only; desktop persists via SQLite
    }
};

// The Connect chat renders in a Kanban-width middle column — keep answers tight.
const CONCISE_INSTRUCTION =
    'You are answering inside a narrow chat pane, so keep replies short and scannable. After you change a connection with a tool, confirm what you did in a few words.';

const buildSystemContent = (
    systemPrompt: string,
    serversContext: string,
    toolsEnabled: boolean,
    contextPreamble = '',
    webSearch = false,
    webBackground = false,
): string => {
    const parts = [systemPrompt + SYSTEM_PROMPT_SUFFIX, SAFETY_GUIDELINES, CONNECT_AGENT_PREAMBLE, CONCISE_INSTRUCTION];
    if (toolsEnabled) parts.push(CONNECT_TOOLS_HINT);
    if (serversContext) parts.push(serversContext);
    if (toolsEnabled) parts.push(TRUTHFUL_REPORTING_HINT);
    if (webSearch) parts.push(webBackground ? WEB_SEARCH_HINT_BACKGROUND : WEB_SEARCH_HINT);
    if (toolsEnabled) parts.push(ASK_QUESTION_HINT);
    if (contextPreamble) parts.push(contextPreamble);
    return parts.filter(Boolean).join('\n\n');
};

export interface ConnectChatEngine {
    conversations: ConnectConversation[];
    activeConversationId: string | null;
    activeConversation: ConnectConversation | null;
    isStreaming: boolean;
    isActiveAwaiting: boolean;
    runStatusById: Record<string, 'running' | 'awaiting'>;
    tokenUsage: { used: number; limit: number; breakdown: ContextCategory[] };
    // True while a background compaction is summarizing this chat's older history.
    isCompacting: boolean;
    modelName: string;
    setModelName: (model: string) => void;
    effort: ThinkLevel;
    effortLevels: ThinkLevel[];
    thinkingSupported: boolean;
    setEffort: (level: ThinkLevel) => void;
    setActiveConversationId: (id: string | null) => void;
    newChat: () => void;
    deleteConversation: (id: string) => void;
    renameConversation: (id: string, name: string) => void;
    send: (content: string, images?: string[]) => Promise<void>;
    editMessage: (messageId: string, content: string, options?: TurnOptions, images?: string[]) => Promise<void>;
    answerActive: (answer: string) => void;
    stop: (id?: string) => void;
    // 🔴 Mid-turn queued messages (the anti-drop fix): visible in the pane's
    // strip, drained into ONE follow-up turn when the live turn ends.
    queuedMessages: QueuedMidTurnMessage[];
    queuedById: Record<string, QueuedMidTurnMessage[]>;
    cancelQueued: (queuedId: string) => void;
    sendQueuedNow: (queuedId: string) => Promise<void>;
}

export interface TurnOptions {
    model?: string;
    think?: ThinkLevel;
}

export function useConnectChat({
    chat,
    section,
}: {
    // The shared composer bundle (models, pulls, cloud, web-search toggle…) —
    // the same shape every pane consumes, assembled per-section in App.tsx.
    chat: KanbanChatProps;
    section?: AppSection;
}): ConnectChatEngine {
    const [conversations, setConversations] = useState<ConnectConversation[]>(loadConnectChats);
    const [activeConversationId, setActiveConversationId] = useState<string | null>(
        () => loadConnectChats()[0]?.id ?? null,
    );
    const [runStatusById, setRunStatusById] = useState<Record<string, 'running' | 'awaiting'>>({});
    const [activeContextLength, setActiveContextLength] = useState<number | null>(null);
    // Live MCP tool defs — repriced into the gauge when servers connect/drop.
    const mcpTools = useMcpTools();

    const runsRef = useRef<Map<string, { abort: AbortController; answer?: (answer: string | null) => void }>>(
        new Map(),
    );
    // 🔴 Mid-turn queued messages (code/midTurnSend.ts): a send while a turn is
    // live is QUEUED (visible in the pane's strip) and drained into ONE
    // follow-up turn by the live turn's finally — never dropped. queuedRef
    // mirrors state for synchronous reads mid-turn; runTurnRef holds the latest
    // runTurn for the drain (same patterns as the Code/Kanban/Models engines).
    const [queuedById, setQueuedById] = useState<Record<string, QueuedMidTurnMessage[]>>({});
    const queuedRef = useRef(queuedById);
    useEffect(() => {
        queuedRef.current = queuedById;
    }, [queuedById]);
    const queueMessage = useCallback((conversationId: string, content: string, images?: string[]) => {
        const entry: QueuedMidTurnMessage = { id: createId(), content, images };
        setQueuedById((prev) => ({
            ...prev,
            [conversationId]: [...(prev[conversationId] ?? []), entry],
        }));
    }, []);
    const runTurnRef = useRef<typeof runTurn | null>(null);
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

    const chatRef = useRef(chat);
    useEffect(() => {
        chatRef.current = chat;
    }, [chat]);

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

    const anyRunning = useMemo(
        () => Object.values(runStatusById).some((status) => status === 'running'),
        [runStatusById],
    );
    useDbPersist(DOMAIN_CONNECT_CHATS, conversations, anyRunning, saveConnectChatsLocal);
    // Receive cross-window writes (Phase 4 ②): fold in another window's changes,
    // skipping any conversation this window is actively streaming.
    useDomainSync(DOMAIN_CONNECT_CHATS, setConversations, {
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
    const activeEffort = activeConversation?.thinkLevel
        ?? chat.defaultEffort
        ?? activeModelInfo?.thinkDefault;
    const thinkingSupported =
        (activeModelInfo?.capabilities?.includes('thinking') ?? false) || isCloudModelName(activeModel) || isCustomModelName(activeModel);
    const effortLevels = useMemo<ThinkLevel[]>(
        () => (thinkingSupported ? (activeModelInfo?.thinkLevels ?? ['low', 'medium', 'high', 'max']) : []),
        [thinkingSupported, activeModelInfo],
    );
    const toolsSupported = (activeModelInfo?.capabilities?.includes('tools') ?? false) || isCloudModelName(activeModel) || isCustomModelName(activeModel);

    useEffect(() => {
        if (activeConversationId && conversations.some((conversation) => conversation.id === activeConversationId)) {
            return;
        }
        setActiveConversationId(conversations[0]?.id ?? null);
    }, [activeConversationId, conversations]);

    // Keep at most one empty chat — the active one (lazy stubs exempt).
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

    // ── Lazy loading (same mechanics as the other engines) ────────────────────
    const conversationsRef = useRef(conversations);
    useEffect(() => {
        conversationsRef.current = conversations;
    }, [conversations]);

    const ensureLoaded = useCallback(async (conversationId: string): Promise<ChatMessage[]> => {
        const current = conversationsRef.current.find((conversation) => conversation.id === conversationId);
        if (!current || current.messagesLoaded !== false) return current?.messages ?? [];
        const full = await loadFullItem<ConnectConversation>(DOMAIN_CONNECT_CHATS, conversationId);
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

    useEffect(() => {
        if (activeConversationId) void ensureLoadedRef.current(activeConversationId);
    }, [activeConversationId]);

    useEffect(() => {
        if (!activeModel) {
            setActiveContextLength(null);
            return;
        }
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

    // The connections snapshot attached to every turn (the Connect analog of the
    // Kanban board snapshot). mcpTools in the deps keeps it fresh as servers
    // connect/disconnect (serializeServers reads the same runtime state).
    const serversContext = useMemo(() => serializeServers(), [mcpTools]);

    // Estimated size of the NEXT request — prices exactly what runTurn sends.
    const tokenUsage = useMemo(() => {
        const toolsEnabled = toolsSupported;
        const isCloud = isCloudModelName(activeModel);
        const paidCloud = isPaidCloudUser(chat.cloudSignedIn, chat.cloudGate);
        const webToggleOn = chat.webSearchEnabled && (isCloud || chat.webSearchAvailable);
        const webOn = toolsEnabled && (paidCloud || webToggleOn);
        const webBackground = paidCloud && !webToggleOn;
        const systemContent = buildSystemContent(chat.systemPrompt, serversContext, toolsEnabled, '', webOn, webBackground);
        const historyTurns = buildHistoryTurns(activeConversation?.messages ?? [], {
            ...AGE_DEFAULTS,
            forEstimate: true,
        });
        const tools = toolsEnabled
            ? [...connectToolDefinitions, ...mcpTools, ASK_QUESTION_TOOL, END_CONVERSATION_TOOL, ...(webOn && !isCloud ? webToolDefinitions : [])]
            : undefined;
        const toolTokens = estimateToolDefTokens(tools);
        const serversTokens = estimateText(serversContext);
        const systemTurnTokens = estimateTurnTokens({ content: systemContent });
        const systemBaseTokens = Math.max(0, systemTurnTokens - serversTokens);
        // History exactly as the request replays it: compaction first, aging second.
        const compaction = activeConversation?.compaction;
        const resolved = resolveCompaction(activeConversation?.messages ?? [], compaction);
        const summaryTokens = resolved ? estimateCompactionTokens(compaction) : 0;
        const { messages: messageTokens, toolResults: toolResultTokens } = splitHistoryTokens(
            resolved ? historyTurns.slice(resolved.fromIndex) : historyTurns,
        );
        const breakdown: ContextCategory[] = [
            { key: 'system', label: 'System prompt', tokens: systemBaseTokens },
            { key: 'servers', label: 'Connections', tokens: serversTokens },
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
    }, [
        chat.systemPrompt,
        chat.webSearchEnabled,
        chat.webSearchAvailable,
        chat.cloudSignedIn,
        chat.cloudGate,
        toolsSupported,
        activeModel,
        serversContext,
        mcpTools,
        activeConversation?.messages,
        activeConversation?.compaction,
        activeContextLength,
    ]);

    const updateConversation = useCallback(
        (conversationId: string, updater: (conversation: ConnectConversation) => ConnectConversation) => {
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
                for await (const chunk of streamChat({ model, messages: request, numCtx: window, appTag: 'desktop', keepAlive: '30m' })) {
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
        (): ConnectConversation => ({
            id: createId(),
            title: 'New chat',
            messages: [],
            createdAt: Date.now(),
            updatedAt: Date.now(),
            // Initialize lastClickedAt to creation time so new conversations sort by
            // creation order until the user clicks them. This prevents agent activity
            // (which bumps updatedAt) from affecting the Recent sort order.
            lastClickedAt: Date.now(),
        }),
        [],
    );

    // ── The tool-calling turn loop (see useKanbanChat for the full comments) ──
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
                // Estimated tokens of the advertised tool schemas — priced into the
                // pre-send budget check.
                toolTokens: number;
                // Called when the turn ends with the conversation near the window
                // (COMPACT_SOFT_FRACTION) — the engine kicks off a background compaction.
                onContextPressure?: (estimatedTokens: number, window: number) => void;
            },
        ): Promise<void> => {
            let acc = '';
            let thinking = '';
            let thinkingStart: number | null = null;
            let thinkingMs: number | undefined;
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
                const modelContext = await resolveModelContextLength(run.model).catch(() => null);
                const useTools = run.toolsEnabled;
                const isCloud = isCloudModelName(run.model);
                // Live MCP tools read fresh at turn start, so a server the user
                // just connected is immediately callable.
                const tools = useTools
                    ? [
                          ...connectToolDefinitions,
                          ...mcpToolDefinitions(),
                          // Tools published by installed .aip apps (answered live
                          // while the owning app is open).
                          ...appToolDefinitions(),
                          ASK_QUESTION_TOOL,
                          // Safety termination tool — advertised in every tool-capable
                          // turn so the model can end + reset the chat on a safety
                          // violation (NSFW / companion / suicidal). See lib/safety.ts.
                          END_CONVERSATION_TOOL,
                          ...(run.webSearch && !isCloud ? webToolDefinitions : []),
                      ]
                    : undefined;
                const toolTokens = estimateToolDefTokens(tools);
                const executor = useTools ? createConnectToolExecutor() : null;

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

                const messages: ChatTurn[] = [...requestMessages];
                const turnStart = messages.length;

                const MAX_TOOL_ROUNDS = 8;
                const MAX_STREAM_RETRIES = 2;
                let streamRetriesLeft = MAX_STREAM_RETRIES;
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
                                    keepAlive: '30m',
                                    appTag: 'desktop',
                                    webSearch: run.webSearch && isCloud,
                                },
                                signal,
                            );

                        try {
                            const stream = makeStream(run.signal);
                            for await (const chunk of stream) {
                                if (chunk.thinking) {
                                    if (thinkingStart === null) thinkingStart = Date.now();
                                    thinking += `${thinking === thinkingAtRoundStart && thinking ? '\n\n' : ''}${chunk.thinking}`;
                                }
                                if (chunk.content) {
                                    if (thinkingStart !== null && thinkingMs === undefined) {
                                        thinkingMs = Date.now() - thinkingStart;
                                    }
                                    acc += `${!roundContent && acc ? '\n\n' : ''}${chunk.content}`;
                                    roundContent += chunk.content;
                                }
                                if (chunk.toolCalls?.length) toolCalls.push(...chunk.toolCalls);
                                flush();
                            }
                            break;
                        } catch (err) {
                            if (
                                err instanceof StreamInterruptedError &&
                                !err.preStream &&
                                streamRetriesLeft > 0 &&
                                !run.signal.aborted
                            ) {
                                streamRetriesLeft -= 1;
                                await new Promise((resolve) =>
                                    setTimeout(resolve, 400 * (MAX_STREAM_RETRIES - streamRetriesLeft)),
                                );
                                if (run.signal.aborted) throw err;
                                continue;
                            }
                            throw err;
                        }
                    }

                    if (roundContent.includes('⚙')) sawGear = true;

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

                    if (!executor || toolCalls.length === 0) {
                        // 🔴 Degenerate-stub guard (the "Verified." bug): after the
                        // self-verification pass the model can end the turn with ONLY
                        // a bare confirmation token ("Verified.") and no answer — the
                        // real answer was discarded before the corrective re-stream,
                        // so accepting the stub leaves the user with a one-word reply
                        // and nothing else. Retry once with a corrective nudge; if the
                        // model still only confirms, drop the stub (the transcript
                        // keeps the tool record, or shows a clear notice) instead of
                        // silently accepting it as the answer.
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
                                const droppedNotice = acc.trim() ? STUB_REPLY_TRIMMED_NOTICE : STUB_REPLY_NOTICE;
                                acc = `${acc}${acc ? '\n\n' : ''}${droppedNotice}`;
                                finalProse = droppedNotice;
                                roundContent = '';
                                flush();
                                break;
                            }
                        }
                        finalProse = roundContent;
                        // Self-verification, Connect flavor: the model claimed a
                        // connection change (or imitated a ⚙ line) while nothing was
                        // mutated → confront it with the REAL state, once per turn.
                        if (executor && !verified) {
                            const suspect = sawGear || (!executor.mutated && makesServerClaims(roundContent));
                            if (suspect) {
                                const servers = serializeServers();
                                if (servers.startsWith('# MCP connections')) {
                                    verified = true;
                                    const claims = stripToolAnnotations(roundContent) || 'that you changed a connection';
                                    verifiedProse = claims;
                                    messages.push({ role: 'system', content: buildServersVerifyPrompt(claims, servers) });
                                    continue;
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

                    messages.push({ role: 'assistant', content: roundContent, tool_calls: toolCalls, thinking: thinking.slice(thinkingAtRoundStart.length) || undefined });
                    let endTurn = false;
                    for (const call of toolCalls) {
                        const toolName = call.function?.name ?? 'tool';
                        if (toolName === ASK_QUESTION_NAME) {
                            const { question, options } = parseAskQuestion(call.function?.arguments);
                            const q = question || 'Could you clarify what you’d like?';
                            const answer = await askUser(q, options);
                            setRunStatus(conversationId, 'running');
                            if (answer === null) {
                                patchMessage(conversationId, assistantId, {
                                    pendingQuestion: undefined,
                                    questionOptions: undefined,
                                });
                                messages.push({ role: 'tool', content: '(No answer — the user stopped.)', tool_name: toolName });
                                endTurn = true;
                                break;
                            }
                            acc += `${acc ? '\n\n' : ''}> **Question:** ${q}\n>\n> **You:** ${answer}`;
                            patchMessage(conversationId, assistantId, {
                                content: acc,
                                pendingQuestion: undefined,
                                questionOptions: undefined,
                            });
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
                        } else if (run.webSearch && WEB_TOOL_NAMES.has(toolName)) {
                            // Live web search/fetch through the local daemon's proxy.
                            // Cloud models use server-side search (x-chatoss-web-search
                            // header) and the client tools aren't advertised to them —
                            // but if a cloud model still emits a web_search/web_fetch
                            // call, dispatch it here rather than erroring "unknown tool".
                            const outcome = await executeWebTool(call, run.signal);
                            messages.push({ role: 'tool', content: capToolResult(outcome.result, toolName), tool_name: toolName });
                            acc += `${acc ? '\n\n' : ''}⚙ \`${toolName}\` — ${outcome.note}`;
                            flush();
                        } else if (isMcpToolName(toolName)) {
                            // A live tool from one of the user's connected MCP servers.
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
                            const result = await executor.execute(call);
                            messages.push({ role: 'tool', content: capToolResult(result, toolName), tool_name: toolName });
                            // Bulky reads stay out of the narrow transcript — note the
                            // action, not the dump.
                            const note =
                                toolName === 'list_servers'
                                    ? 'read the current connections'
                                    : toolName === 'get_server_tools'
                                      ? result.startsWith('Error')
                                          ? result
                                          : `read ${String((call.function?.arguments as Record<string, unknown>)?.server ?? 'a server')}'s tools`
                                      : toolName === 'list_featured_connectors'
                                        ? 'read the featured connectors'
                                        : result;
                            acc += `${acc ? '\n\n' : ''}⚙ \`${toolName}\` — ${note}`;
                            flush();
                        }
                    }
                    if (endTurn) break;
                }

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
                    message = `${acc ? `${acc}\n\n` : ''}${cloudProxyErrorMarkdown(err)}`;
                } else if (err instanceof CustomChatError) {
                    message = `${acc ? `${acc}\n\n` : ''}_${error.message}_`;
                } else if (err instanceof StreamInterruptedError && err.serverResponded) {
                    message = `${acc ? `${acc}\n\n` : ''}_${error.message}_${cloudModelErrorHint(run.model)}`;
                } else if (err instanceof StreamInterruptedError && !err.preStream) {
                    message = `${acc ? `${acc}\n\n` : ''}_The connection to Ollama dropped mid-response (the model may have been busy too long). Your partial reply is above — try again; this is usually transient._\n\n_${error.message}_`;
                } else {
                    message = `${acc ? `${acc}\n\n` : ''}Could not reach Ollama. Start it with \`ollama serve\`, then try again.\n\n_${error.message}_`;
                }
                patchMessage(conversationId, assistantId, { content: message });
            }
        },
        [patchMessage, setRunStatus],
    );

    const runTurn = useCallback(
        async (conversationId: string, history: ChatMessage[], content: string, images?: string[], options?: TurnOptions) => {
            const model = options?.model ?? activeModel;
            noteModelUsed(model);
            const modelInfo = chat.models.find((entry) => entry.name === model);
            const isCloud = isCloudModelName(model);
            const isCustom = isCustomModelName(model);
            const modelThinkingSupported = (modelInfo?.capabilities?.includes('thinking') ?? false) || isCloud || isCustom;
            const useThinking = modelThinkingSupported
                ? (options?.think ?? activeEffort)
                : undefined;
            const toolsEnabled = (modelInfo?.capabilities?.includes('tools') ?? false) || isCloud || isCustom;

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
                model,
                ...(useThinking !== undefined ? { think: true, thinkLevel: useThinking } : {}),
                updatedAt: Date.now(),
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
                const urls = extractUrls(content);
                let urlPreamble = '';
                if (urls.length) {
                    const fetched = await fetchUrls(urls);
                    urlPreamble = buildUrlPreamble(fetched);
                    patchMessage(conversationId, assistantMessage.id, {
                        fetchedUrls: fetched.map((page) => ({ url: page.url, ok: page.ok })),
                    });
                }

                const paidCloud = isPaidCloudUser(chat.cloudSignedIn, chat.cloudGate);
                const webToggleOn = chat.webSearchEnabled && (isCloud || chat.webSearchAvailable);
                const webSearch = toolsEnabled && (paidCloud || webToggleOn);
                const webBackground = paidCloud && !webToggleOn;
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
                          ...connectToolDefinitions,
                          ...mcpToolDefinitions(),
                          ...appToolDefinitions(),
                          ASK_QUESTION_TOOL,
                          END_CONVERSATION_TOOL,
                          ...(webSearch && !isCloud ? webToolDefinitions : []),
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
                    const systemContent = buildSystemContent(
                        chat.systemPrompt,
                        serializeServers(),
                        toolsEnabled,
                        urlPreamble,
                        webSearch,
                        webBackground,
                    );
                    const requestMessages: ChatTurn[] = [
                        {
                            role: 'system',
                            content: summaryBlock ? `${systemContent}\n\n${summaryBlock}` : systemContent,
                        },
                        ...buildHistoryTurns(replayed, AGE_DEFAULTS),
                        {
                            role: 'user',
                            content,
                            ...(images?.length ? { images: images.map(dataUrlToBase64) } : {}),
                        },
                    ];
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
                await streamAssistantReply(conversationId, assistantMessage.id, finalRequestMessages, {
                    model,
                    think: useThinking,
                    signal: controller.signal,
                    toolsEnabled,
                    webSearch,
                    toolTokens,
                    // Near the window at turn end → summarize older history in the
                    // background so the NEXT turn starts small. Fire-and-forget; the
                    // in-flight guard dedupes overlapping triggers.
                    onContextPressure: () => {
                        void compactConversation(conversationId, model);
                    },
                });
            } finally {
                // Delete our runsRef entry ONLY if it's still ours (a sendQueuedNow
                // redirect starts a newer turn whose controller replaced ours).
                const currentRunEntry = runsRef.current.get(conversationId);
                const ownedRunEntry = currentRunEntry?.abort === controller;
                if (ownedRunEntry) runsRef.current.delete(conversationId);
                setRunStatus(conversationId, null);
                const viewing = sectionRef.current === 'connect' && activeIdRef.current === conversationId;
                if (!viewing) markUnread(conversationId);
                // 🔴 Drain the messages the user queued while THIS turn ran (see
                // send's queue branch): they combine into ONE follow-up turn, so
                // a mid-turn send is never dropped. Same drain the Kanban/Models
                // engines use (drainQueuedContent in code/midTurnSend.ts).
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
            compactConversation,
            streamAssistantReply,
            updateConversation,
            patchMessage,
            setRunStatus,
            markUnread,
        ],
    );
    runTurnRef.current = runTurn;

    const send = useCallback(
        async (raw: string, images?: string[]) => {
            const content = raw.trim();
            if (!content && !images?.length) return;
            if (activeConversation && runStatusById[activeConversation.id] === 'awaiting') {
                const handle = runsRef.current.get(activeConversation.id);
                if (handle?.answer) {
                    handle.answer(content);
                    return;
                }
            }
            // 🔴 Mid-turn sends are QUEUED, never dropped (the bare `return` here
            // used to silently swallow the message — the 2026-08-31 incident
            // class). Same queue/rerender/drain contract as the other engines;
            // see code/midTurnSend.ts.
            if (activeConversation && runsRef.current.has(activeConversation.id)) {
                queueMessage(activeConversation.id, content, images);
                return;
            }

            let conversation = activeConversation;
            if (!conversation) {
                conversation = createConversation();
                setConversations((prev) => [conversation as ConnectConversation, ...prev]);
                setActiveConversationId(conversation.id);
            }
            const history = await ensureLoaded(conversation.id);
            await runTurn(conversation.id, history, content, images);
        },
        [activeConversation, createConversation, ensureLoaded, queueMessage, runStatusById, runTurn],
    );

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

    const stop = useCallback((id?: string) => {
        const target = (typeof id === 'string' ? id : undefined) ?? activeIdRef.current;
        if (!target) return;
        const run = runsRef.current.get(target);
        run?.answer?.(null);
        run?.abort.abort();
    }, []);

    // Remove a single queued message (the × on a queued chip). Ids are unique,
    // so scan all conversations (same approach as the other engines).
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

    // Jump a queued message to the front: abort the current response (same
    // mechanism as stop), clear the WHOLE queue for that conversation (closes
    // the third-turn race), then send THIS message immediately. Mirrors the
    // other engines' sendQueuedNow.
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
            const run = runsRef.current.get(targetConvoId);
            run?.answer?.(null);
            run?.abort.abort();
            setQueuedById((prev) => {
                const next = { ...prev, [targetConvoId]: [] };
                queuedRef.current = next;
                return next;
            });
            const history = await ensureLoaded(targetConvoId);
            await runTurn(targetConvoId, history, targetMessage.content, targetMessage.images);
        },
        [ensureLoaded, runTurn],
    );

    const newChat = useCallback(() => {
        // Sitting on an unused chat already — nothing to do (lazy stubs exempt).
        if (activeConversation && activeConversation.messagesLoaded !== false && activeConversation.messages.length === 0) {
            return;
        }
        const conversation = createConversation();
        setConversations((prev) => [conversation, ...prev]);
        setActiveConversationId(conversation.id);
    }, [activeConversation, createConversation]);

    const deleteConversation = useCallback((id: string) => {
        setConversations((prev) => prev.filter((conversation) => conversation.id !== id));
    }, []);

    // Wire the safety reset (delete + fresh start) into the ref that
    // streamAssistantReply reads, so the tool loop can trigger it without a
    // forward reference to newChat/deleteConversation.
    useEffect(() => {
        resetConversationRef.current = (id: string) => {
            deleteConversation(id);
            newChat();
        };
    }, [deleteConversation, newChat]);

    const renameConversation = useCallback((id: string, name: string) => {
        const trimmed = name.trim();
        setConversations((prev) =>
            prev.map((conversation) =>
                conversation.id === id ? { ...conversation, title: trimmed || conversation.title } : conversation,
            ),
        );
    }, []);

    const setModelName = useCallback(
        (model: string) => {
            if (activeConversationId) {
                updateConversation(activeConversationId, (conversation) => ({ ...conversation, model }));
            }
            chat.onModelChange(model);
        },
        [activeConversationId, updateConversation, chat],
    );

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

    const activeRunStatus = activeConversationId ? runStatusById[activeConversationId] : undefined;
    const isStreaming = activeRunStatus === 'running';
    const isActiveAwaiting = activeRunStatus === 'awaiting';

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

    const selectConversation = useCallback(
        (id: string | null) => {
            setActiveConversationId(id);
            if (id) {
                clearUnread(id);
                // Stamp lastClickedAt — the ONLY input to Recent sorting. This is a
                // user-driven selection (a click), never agent activity.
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
