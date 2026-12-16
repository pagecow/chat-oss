// 🔴 THE CHAT SECTION'S READ MIGRATION — the additive widening, over the `chat`
// domain. See connect/connectStorage.ts for the full rationale.
//
// 🔴 THIS IS THE ONE THAT HOLDS THE USER'S GENERAL CHAT HISTORY. Connect's chats
// are about MCP servers and Models' are about the picker; this domain is the
// main assistant — the largest and least reconstructible thing the migration
// touches. Its rows carry `folderId` and `pinned`, which are how the sidebar is
// organised, so both are asserted explicitly in chatMigration.test.ts rather
// than left to the general "nothing was dropped" loop.
//
// `projectRoot` is null: the Chat section is a general assistant with no repo,
// and useChat's surface gate keeps it null rather than trusting this site.

import { makeCodeStorage, type ConversationAdopter } from '../code/storage';
import type { CodeConversation } from '../code/types';
import { DOMAIN_CHAT } from '../lib/db';

/** Unchanged — App.tsx's STORAGE_KEY, the browser-preview fallback. */
export const CHAT_CONVERSATIONS_LS_KEY = 'chatoss.conversations.v1';

export const adoptChatConversation: ConversationAdopter = (row) => {
    const stored = (row ?? {}) as Partial<CodeConversation>;
    return {
        ...stored,
        projectRoot: stored.projectRoot ?? null,
    } as CodeConversation;
};

export const chatStorage = makeCodeStorage(DOMAIN_CHAT, CHAT_CONVERSATIONS_LS_KEY, adoptChatConversation);
