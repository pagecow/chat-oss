// Persistence for the Kanban domain. On desktop the SQLite content store is the
// authority: initContentStore() (lib/db.ts) preloads boards + project folders in
// full (they must be fully in memory — the tool executor deep-clones them
// synchronously) and Kanban chats as lazy sidebar stubs, before render. Saves go
// through the dirty-diff domain savers (useDbPersist) in the hooks. localStorage
// is only the browser-preview fallback (no Tauri bridge there).
//
// Foundation-owned. Feature tasks read/write Kanban state through the KanbanStore
// hook (useKanbanStore.ts), not through these functions directly.

import type { KanbanBoard, KanbanConversation, KanbanFolder, KanbanSpace } from './types';
import { DOMAIN_KANBAN_BOARDS, DOMAIN_KANBAN_CHATS, DOMAIN_KANBAN_FOLDERS, DOMAIN_KANBAN_SPACES, getPreloadedContent } from '../lib/db';

export const BOARDS_KEY = 'chatoss.kanban.boards.v1';
export const PROJECT_FOLDERS_KEY = 'chatoss.kanban.folders.v1';
export const SPACES_KEY = 'chatoss.kanban.spaces.v1';
export const ACTIVE_BOARD_KEY = 'chatoss.kanban.activeBoard.v1';
export const CHAT_CONVERSATIONS_KEY = 'chatoss.kanban.chats.v1';

const readLocalArray = <T>(key: string): T[] => {
    try {
        const stored = localStorage.getItem(key);
        if (!stored) return [];
        const parsed = JSON.parse(stored) as T[];
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
};

const writeLocalArray = (key: string, value: readonly unknown[]): void => {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch {
        // over quota — the preview is best-effort; desktop uses SQLite
    }
};

// Load order: the SQLite preload cache (desktop), else localStorage (browser preview).
const loadCached = <T>(domain: string, lsKey: string): T[] => {
    const preloaded = getPreloadedContent(domain);
    if (preloaded) return preloaded as T[];
    return readLocalArray<T>(lsKey);
};

export const loadBoards = (): KanbanBoard[] => loadCached<KanbanBoard>(DOMAIN_KANBAN_BOARDS, BOARDS_KEY);

export const loadProjectFolders = (): KanbanFolder[] =>
    loadCached<KanbanFolder>(DOMAIN_KANBAN_FOLDERS, PROJECT_FOLDERS_KEY);

export const loadSpaces = (): KanbanSpace[] => loadCached<KanbanSpace>(DOMAIN_KANBAN_SPACES, SPACES_KEY);

export const loadChatConversations = (): KanbanConversation[] =>
    loadCached<KanbanConversation>(DOMAIN_KANBAN_CHATS, CHAT_CONVERSATIONS_KEY);

// Browser-preview fallback writers (desktop saves go through the domain savers).
export const saveBoardsLocal = (boards: readonly KanbanBoard[]): void => writeLocalArray(BOARDS_KEY, boards);

export const saveProjectFoldersLocal = (folders: readonly KanbanFolder[]): void =>
    writeLocalArray(PROJECT_FOLDERS_KEY, folders);

export const saveSpacesLocal = (spaces: readonly KanbanSpace[]): void => writeLocalArray(SPACES_KEY, spaces);

export const saveChatConversationsLocal = (chats: readonly KanbanConversation[]): void =>
    writeLocalArray(CHAT_CONVERSATIONS_KEY, chats);

// The active board id is small UI state — plain localStorage on every platform.
export const loadActiveBoardId = (): string | null => {
    try {
        return localStorage.getItem(ACTIVE_BOARD_KEY) || null;
    } catch {
        return null;
    }
};

export const saveActiveBoardId = (id: string | null): void => {
    try {
        if (id) localStorage.setItem(ACTIVE_BOARD_KEY, id);
        else localStorage.removeItem(ACTIVE_BOARD_KEY);
    } catch {
        // ignore
    }
};
