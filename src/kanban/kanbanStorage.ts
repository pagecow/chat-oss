// 🔴 KANBAN'S READ MIGRATION — the additive widening, over the kanban_chats
// domain. See connect/connectStorage.ts for the full rationale.
//
// 🔴 KANBAN IS THE ONE WITH A FIELD OF ITS OWN. Where ConnectConversation and
// ModelsConversation are pure subsets of CodeConversation apart from
// `projectRoot`, KanbanConversation adds `boardId` (the project the chat belongs
// to) and `folderId`. Those are not incidental: a Kanban chat with no boardId is
// orphaned out of its project in the sidebar. They are carried through here by
// the spread AND typed on CodeConversation as `SurfaceConversationFields`, so
// nothing along the write path can drop them by reconstructing a conversation
// field-by-field.
//
// `projectRoot` is null for the same reason it is on the other two surfaces: a
// Kanban chat is about a BOARD, not a repo, and useChat's surface gate keeps
// it null rather than trusting this one site.

import { makeCodeStorage, type ConversationAdopter } from '../code/storage';
import type { CodeConversation } from '../code/types';
import { DOMAIN_KANBAN_CHATS } from '../lib/db';
import { CHAT_CONVERSATIONS_KEY } from './storage';

export const adoptKanbanConversation: ConversationAdopter = (row) => {
    const stored = (row ?? {}) as Partial<CodeConversation>;
    return {
        ...stored,
        projectRoot: stored.projectRoot ?? null,
    } as CodeConversation;
};

/** Kanban's persistence for the shared engine. The domain and the localStorage
 *  key are the ones its chats already live under — unchanged, so the engine
 *  reads and writes exactly the rows the user has. */
export const kanbanStorage = makeCodeStorage(
    DOMAIN_KANBAN_CHATS,
    CHAT_CONVERSATIONS_KEY,
    adoptKanbanConversation,
);
