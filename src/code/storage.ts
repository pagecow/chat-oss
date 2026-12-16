import type { CodeConversation } from './types';
import type { ChatMessage } from '../components/ChatPanel';
import { getPreloadedContent } from '../lib/db';

// Transient run-state (a mid-turn command/publish approval, a pending question, or
// a running-tool indicator) is persisted on the message so its card survives
// re-renders — but it CANNOT survive a process restart: the turn that was awaiting
// the decision died with the old process, so after relaunch the buttons resolve
// nothing (the "click does nothing" bug). Strip it whenever conversations load from
// storage, so a relaunch never shows a stale, dead approval card. isPlan/planStatus
// are deliberately KEPT — a plan's Approve/Revise starts a fresh turn and still works.
export const stripRunState = (messages: ChatMessage[]): ChatMessage[] => {
    let changed = false;
    const out = messages.map((m) => {
        if (
            m.pendingQuestion === undefined &&
            m.questionOptions === undefined &&
            m.pendingCommand === undefined &&
            m.pendingCommandRisk === undefined &&
            m.pendingPublish === undefined &&
            m.pendingStorePublish === undefined &&
            m.pendingPrReview === undefined &&
            m.pendingSubagentSpawn === undefined &&
            m.pendingTerminalSpawn === undefined &&
            m.runningTool === undefined
        ) {
            return m;
        }
        changed = true;
        return {
            ...m,
            pendingQuestion: undefined,
            questionOptions: undefined,
            pendingCommand: undefined,
            pendingCommandRisk: undefined,
            pendingPublish: undefined,
            pendingStorePublish: undefined,
            pendingPrReview: undefined,
            pendingSubagentSpawn: undefined,
            pendingTerminalSpawn: undefined,
            runningTool: undefined,
        };
    });
    return changed ? out : messages;
};

const sanitizeConversations = (list: CodeConversation[]): CodeConversation[] =>
    list.map((conversation) =>
        conversation.messages && conversation.messages.length
            ? { ...conversation, messages: stripRunState(conversation.messages) }
            : conversation,
    );

/**
 * 🔴 THE READ MIGRATION SEAM. A surface being moved onto this engine already has
 * the user's REAL chat history persisted under its own domain, in its own
 * conversation TYPE (ConnectConversation, ModelsConversation, …). Those rows are
 * a near-subset of CodeConversation — they are forks of one shape — but they are
 * missing the fields this engine requires (`projectRoot` above all).
 *
 * `adopt` widens one stored row into a CodeConversation AS IT IS READ. It is
 * deliberately a READ-side transform:
 *   • it is ADDITIVE — it only fills in fields the old row never had, so every
 *     field the old engine wrote survives untouched; and
 *   • it leaves the STORED rows alone until the engine next saves them, and even
 *     then it only adds keys, so reverting the surface to its old engine still
 *     reads its chats (the old reader ignores the extra keys).
 * That reversibility is the same rule the SQLite migration follows, and it is
 * the whole reason a surface migration is safe to ship one surface at a time:
 * a wiring bug shows up in tests, but a data-shape bug shows up as a user's
 * missing conversation.
 */
export type ConversationAdopter = (row: unknown) => CodeConversation;

// Persistence for the Code section's chats. On desktop the SQLite content store
// is the authority: initContentStore() preloads this domain before render —
// sidebar STUBS (metadata + `messages: []` + `messagesLoaded: false`) plus the
// newest conversation hydrated — and useChat persists through the dirty-diff
// domain saver (useDbPersist). localStorage is only the browser-preview fallback
// (no Tauri bridge there).
//
// Create reuses the Code engine with its OWN persistence domain, so its chats
// are kept separate from Code chats. makeCodeStorage() builds a domain-scoped
// loader/saver pair; the Code section uses the hardcoded default below, Create
// builds one for DOMAIN_CREATE_CHATS.
export interface CodeStorage {
    domain: string;
    lsKey: string;
    load: () => CodeConversation[];
    saveLocal: (conversations: readonly CodeConversation[]) => void;
}

export const makeCodeStorage = (domain: string, lsKey: string, adopt?: ConversationAdopter): CodeStorage => ({
    domain,
    lsKey,
    load: () => {
        const widen = (rows: unknown[]): CodeConversation[] =>
            sanitizeConversations(adopt ? rows.map(adopt) : (rows as CodeConversation[]));
        const preloaded = getPreloadedContent(domain);
        if (preloaded) return widen(preloaded);
        try {
            const stored = localStorage.getItem(lsKey);
            const parsed = stored ? JSON.parse(stored) : [];
            return Array.isArray(parsed) ? widen(parsed) : [];
        } catch {
            return [];
        }
    },
    saveLocal: (conversations: readonly CodeConversation[]) => {
        try {
            localStorage.setItem(lsKey, JSON.stringify(conversations));
        } catch {
            // over quota — the preview is best-effort; desktop uses SQLite
        }
    },
});

// The Code section's storage (the original constants). Create builds its own
// via makeCodeStorage(DOMAIN_CREATE_CHATS, 'chatoss.create.chats.v1').
const CODE_CONVERSATIONS_KEY = 'chatoss.code.chats.v1';

export const codeStorage = makeCodeStorage('code_chats', CODE_CONVERSATIONS_KEY);

// Back-compat exports for the existing import sites (Code's own engine).
export const loadCodeConversations = codeStorage.load;
export const saveCodeConversationsLocal = codeStorage.saveLocal;
