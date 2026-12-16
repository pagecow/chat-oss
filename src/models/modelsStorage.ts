// 🔴 MODELS' READ MIGRATION — the same additive widening Connect gets, over the
// Models chats domain. See connect/connectStorage.ts for the full rationale;
// the short version:
//
// `ModelsConversation` is field-for-field the same shape as
// `ConnectConversation` (both are forks of one conversation type), and both are
// a subset of `CodeConversation` except for `projectRoot`, which the engine
// requires and neither surface has any concept of. So the migration is one
// added key, applied as the rows are READ, leaving them readable by the engine
// this replaces.
//
// Models' chats are about the model PICKER, not a repo — `projectRoot` is null
// here for the same reason it is in Connect, and useChat's surface gate
// keeps it null rather than trusting this one site.

import { makeCodeStorage, type ConversationAdopter } from '../code/storage';
import type { CodeConversation } from '../code/types';
import { DOMAIN_MODELS_CHATS } from '../lib/db';

/** Unchanged from useModelsChat's CHATS_LS_KEY — the browser-preview fallback.
 *  A new key would strand a preview user's chats behind something nothing
 *  reads, and "my chats vanished" looks identical to data loss. */
export const MODELS_CHATS_LS_KEY = 'chatoss.models.chats.v1';

export const adoptModelsConversation: ConversationAdopter = (row) => {
    const stored = (row ?? {}) as Partial<CodeConversation>;
    return {
        ...stored,
        projectRoot: stored.projectRoot ?? null,
    } as CodeConversation;
};

export const modelsStorage = makeCodeStorage(
    DOMAIN_MODELS_CHATS,
    MODELS_CHATS_LS_KEY,
    adoptModelsConversation,
);
