// 🔴 CONNECT'S READ MIGRATION — widening the user's existing Connect chats into
// the shared engine's conversation shape, additively.
//
// Connect's chats live in SQLite under DOMAIN_CONNECT_CHATS as
// `ConnectConversation` rows, written by the engine that used to power the
// Connect pane (`useConnectChat.ts`). Moving Connect onto the shared Code engine
// means those same rows are now read as `CodeConversation`. This module is that
// read.
//
// 🔴 WHAT ACTUALLY DIFFERS, measured — not assumed. Every field a
// ConnectConversation has (id, title, messages, model, think, thinkLevel,
// unread, createdAt, updatedAt, lastToolRunAt, lastClickedAt, compaction, and
// the LazyLoadable pair messagesLoaded/messageCount) exists on CodeConversation
// with the SAME name and type. The only thing missing is `projectRoot`, which
// CodeConversation REQUIRES and Connect has no concept of. So the migration is
// one added key.
//
// 🔴 WHY `projectRoot` IS null AND NOT the open project. It is tempting to let a
// Connect chat inherit whatever folder the Code section has open, because that
// is what the engine's own `newConversation` does. That would be wrong twice
// over: the agent would be handed a repo's project-context block in a chat about
// MCP servers (several KB of irrelevant context per message), and Connect's
// chats would silently become project-scoped, so opening a different folder
// would change what a stored Connect chat claims to be about. Connect has no
// project — null is the honest value, and `useChat`'s surface gate keeps it
// null for every non-coding surface rather than trusting this one site.
//
// Nothing is dropped: unknown keys on a stored row are carried through
// verbatim, so a row written by a future version (or by the old engine) round-
// trips intact, and reverting the pane to `useConnectChat` still reads its
// chats — the added `projectRoot` is simply a key it does not look at.

import { makeCodeStorage, type ConversationAdopter } from '../code/storage';
import type { CodeConversation } from '../code/types';
import { DOMAIN_CONNECT_CHATS } from '../lib/db';

/** The localStorage key the Connect engine has always used (browser-preview
 *  fallback only — desktop persists through SQLite). Kept BYTE-IDENTICAL to
 *  useConnectChat's CHATS_LS_KEY: changing it would strand a preview user's
 *  chats behind a key nothing reads. */
export const CONNECT_CHATS_LS_KEY = 'chatoss.connect.chats.v1';

/**
 * Widen one stored Connect chat into the engine's conversation shape.
 *
 * Spread-first, then fill: an unrecognised key survives, and a row that ALREADY
 * carries `projectRoot` (one this engine has saved before) keeps its own value
 * rather than being reset — re-reading a migrated row must be a no-op, or every
 * load would fight whatever the last save wrote.
 */
export const adoptConnectConversation: ConversationAdopter = (row) => {
    const stored = (row ?? {}) as Partial<CodeConversation>;
    return {
        ...stored,
        projectRoot: stored.projectRoot ?? null,
    } as CodeConversation;
};

/** Connect's persistence for the shared engine: its own SQLite domain, its own
 *  localStorage key, and the read migration above. The domain is UNCHANGED, so
 *  the engine reads and writes exactly the rows the user already has. */
export const connectStorage = makeCodeStorage(
    DOMAIN_CONNECT_CHATS,
    CONNECT_CHATS_LS_KEY,
    adoptConnectConversation,
);
