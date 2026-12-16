// 🔴 MODELS ("Model scout") ON THE SHARED ENGINE — the thin adapter.
//
// Card 6, Phase 3b, surface 2 of 4. Same shape as connect/useConnectEngine.ts:
// the pane is untouched, the engine does the work, and this module is only the
// boundary. `useModelsChat.ts` stays in the repo as the rollback path — a
// rollback that only works while the thing you roll back to still exists.
//
// 🔴 WHAT THIS FILE OWNS THAT CONNECT'S DOES NOT: the picker's own inputs. The
// Models agent reasons over the browsable cloud catalog, the enrichment index
// and the user's custom provider rows, none of which App owns — the old engine
// self-loaded all three, module-cached per launch, and that loading has to come
// with it. It is reproduced here verbatim rather than shared with the old
// engine, so the rollback path keeps working unchanged.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppSection } from '../components/SectionSwitcher';
import type { KanbanChatProps } from '../kanban/KanbanSection';
import type { KanbanStore } from '../kanban/useKanbanStore';
import { useChat } from '../code/useChat';
import { INERT_CODE_SESSION } from '../code/inertCodeSession';
import type { SurfacePrompt } from '../lib/chatSurfaces';
import { useMcpTools } from '../lib/mcpRuntime';
import type { ThinkLevel } from '../lib/ollama';
import { fetchBrowsableCloudModels, type CloudModel } from '../lib/cloud';
import { fetchModelMeta, type ModelMeta } from '../lib/modelMeta';
import { customModelRows, loadProviders, onProvidersChanged, type CustomModelRow } from '../lib/apiKeys';
import {
    createModelsToolExecutor,
    modelsToolDefinitions,
    type ModelsToolContext,
} from '../lib/modelsTools';
import { buildModelsSystemContent, joinModelsContext, openModelsTurn } from './modelsSurface';
import { modelsStorage } from './modelsStorage';
import type { ModelsAgentData, ModelsChatEngine } from './useModelsChat';

// Module-cached per launch, exactly as the old engine had it: the Models page
// keeps its own copy and both are server-cached, so the double fetch is cheap
// and neither flash-blocks the other.
let cachedAgentCatalog: CloudModel[] | null = null;

export function useModelsEngine({
    chat,
    data,
    kanban,
    section,
}: {
    chat: KanbanChatProps;
    data: ModelsAgentData;
    /** Models advertises NO Kanban tools (families: core/models/web/mcp). This
     *  is read-only plumbing for the engine's shared `boards` member. */
    kanban: KanbanStore;
    section?: AppSection;
}): ModelsChatEngine {
    const [catalog, setCatalog] = useState<CloudModel[]>(() => cachedAgentCatalog ?? []);
    const [meta, setMeta] = useState<Map<string, ModelMeta>>(() => new Map());
    const [customRows, setCustomRows] = useState<CustomModelRow[]>(() => customModelRows());
    const mcpTools = useMcpTools();

    // Latest executor inputs, read at TURN START so an in-flight turn never
    // closes over stale picker state — the user may save or remove rows in the
    // UI between turns, and the handlers are stable but the arrays are
    // snapshots. (Verbatim from the engine this replaces.)
    const dataRef = useRef(data);
    dataRef.current = data;
    const chatRef = useRef(chat);
    chatRef.current = chat;
    const catalogRef = useRef(catalog);
    catalogRef.current = catalog;
    const metaRef = useRef(meta);
    metaRef.current = meta;
    const customRowsRef = useRef(customRows);
    customRowsRef.current = customRows;

    useEffect(() => {
        if (cachedAgentCatalog && cachedAgentCatalog.length) return;
        let cancelled = false;
        void fetchBrowsableCloudModels().then((list) => {
            if (list.length) cachedAgentCatalog = list;
            if (!cancelled && list.length) setCatalog(list);
        });
        return () => {
            cancelled = true;
        };
    }, []);
    useEffect(() => {
        let cancelled = false;
        void fetchModelMeta().then((map) => {
            if (!cancelled && map.size) setMeta(map);
        });
        return () => {
            cancelled = true;
        };
    }, []);
    useEffect(() => {
        void loadProviders().then(() => setCustomRows(customModelRows()));
        return onProvidersChanged(() => setCustomRows(customModelRows()));
    }, []);

    const buildToolContext = useCallback(
        (): ModelsToolContext => ({
            catalog: catalogRef.current,
            meta: metaRef.current,
            locals: chatRef.current.models,
            customRows: customRowsRef.current,
            savedModels: dataRef.current.savedModels,
            activeModel: chatRef.current.modelName,
            canRunCloud: dataRef.current.canRunCloud,
            onSaveModel: dataRef.current.onSaveModel,
            onUnsaveModel: dataRef.current.onUnsaveModel,
            onSelectModel: dataRef.current.onSelectModel,
            onCloudSelect: dataRef.current.onCloudSelect,
        }),
        [],
    );

    // The picker snapshot attached to every turn (the models-domain analog of
    // the Kanban board snapshot). Built through a READ-ONLY executor — the
    // handlers are deliberately stubbed out, because rendering the picker must
    // never save, remove or select anything.
    const pickerContext = useMemo(() => {
        const executor = createModelsToolExecutor({
            catalog,
            meta,
            locals: chat.models,
            customRows,
            savedModels: data.savedModels,
            activeModel: chat.modelName,
            canRunCloud: data.canRunCloud,
            onSaveModel: () => {},
            onUnsaveModel: () => {},
            onSelectModel: () => {},
            onCloudSelect: () => {},
        });
        return executor.execute({ function: { name: 'list_picker', arguments: {} } });
    }, [catalog, meta, chat.models, chat.modelName, customRows, data.savedModels, data.canRunCloud]);

    const catalogLine = useMemo(
        () =>
            catalog.length
                ? `Cloud catalog: ${catalog.length} models are browsable via search_models (filters: query, capabilities, max_usage, min_context; sorts: popular/newest/swe/terminal/context/cheapest).`
                : 'Cloud catalog: not loaded right now (network?) — picker tools still work.',
        [catalog.length],
    );

    const surfacePrompt: SurfacePrompt = useMemo(
        () => ({
            context: joinModelsContext(pickerContext, catalogLine),
            // The gauge popover has always called this "Picker state". Keep it.
            contextKey: 'picker',
            contextLabel: 'Picker state',
            // As its old engine did — a pasted model card / provider page is
            // exactly the kind of link a Models chat is about.
            fetchMessageUrls: true,
            build: buildModelsSystemContent,
        }),
        [pickerContext, catalogLine],
    );

    // 🔴 A FRESH executor per turn, built from the CURRENT inputs. The factory is
    // re-created whenever buildToolContext changes (it does not — it reads refs)
    // so the engine's own ref-held copy stays correct either way.
    const surfaceTurn = useCallback(() => openModelsTurn(buildToolContext), [buildToolContext]);

    const engine = useChat({
        chat,
        code: INERT_CODE_SESSION,
        kanban,
        section,
        viewingSection: 'models',
        surface: 'models',
        storage: modelsStorage,
        surfaceTools: modelsToolDefinitions,
        surfaceTurn,
        surfacePrompt,
    });

    // ── The boundary adapter (see useConnectEngine for the rationale) ────────
    const newChat = useCallback(() => engine.newChat(null), [engine]);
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

    // mcpTools is read only to keep the prompt fresh when servers connect/drop;
    // referenced here so the dependency is explicit rather than incidental.
    void mcpTools;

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
            // The one real naming mismatch: the pane says "effort", the engine
            // says "thinkLevel". Unset means the model's own default, which the
            // pane renders as "medium".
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
            sendQueuedNow: async (queuedId: string) => {
                engine.sendQueuedNow(queuedId);
            },
        }),
        [engine, newChat, deleteConversation, editMessage],
    );
}
