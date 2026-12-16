// File → Export / Import ChatOSS Data: one JSON bundle carrying every content
// domain, so a user can move all their chats, boards, and code sessions to
// another machine. The bundle format is unchanged from the pre-SQLite era
// ({ app, version, exportedAt, domains: { 'chat.json': {...}, ... } }), so old
// exports import cleanly — only the storage behind it moved to SQLite.
//
// Export reads the FULL rows from SQLite (the in-memory stores hold lazy stubs
// now, so memory is not a valid source). Import is additive by id: existing
// items are never overwritten, re-importing the same bundle is a no-op.
//
// 🔴 Deliberately NOT secret-redacted (postmortem card 10). This is a
// byte-fidelity BACKUP/RESTORE path, not a share: `applyImportBundle` writes
// the rows back verbatim, so redacting here would silently destroy whatever
// it removed on every migrate. Transcript redaction lives at write time
// (the Code engine's toolResult verb) and in the SHARE path
// (`conversationToMarkdown` — the "Copy chat" buttons), never here.

import { CONTENT_FILES } from './db';
import { dbBulkUpsert, dbGetAll, dbList, hasDesktopBridge } from './desktop';

const APP_TAG = 'ChatOSS';

export interface ExportBundle {
    app: string;
    version: number;
    exportedAt: string;
    // file name (e.g. 'chat.json') → that domain's object (same shape as the old backup files).
    domains: Record<string, Record<string, unknown>>;
}

export interface ImportCounts {
    chats: number;
    boards: number;
    kanbanChats: number;
    codeChats: number;
    total: number;
}

const safeParse = (raw: string): Record<string, unknown> | null => {
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
        return null;
    }
};

const readLocalArray = (key: string): unknown[] => {
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
};

// Snapshot all non-empty domains into a single portable bundle. Async now: the
// full rows come from SQLite (or localStorage in the browser preview).
export async function buildExportBundle(): Promise<ExportBundle> {
    const domains: Record<string, Record<string, unknown>> = {};
    for (const { file, parts } of CONTENT_FILES) {
        const obj: Record<string, unknown> = { version: 1 };
        let any = false;
        for (const part of parts) {
            const items = hasDesktopBridge()
                ? (await dbGetAll(part.domain)).map(safeParse).filter((x): x is Record<string, unknown> => x !== null)
                : readLocalArray(part.lsKey);
            obj[part.key] = items;
            any = any || items.length > 0;
        }
        if (any) domains[file] = obj;
    }
    return { app: APP_TAG, version: 1, exportedAt: new Date().toISOString(), domains };
}

// Parse + sanity-check a file the user picked for Import. Returns null if it isn't a
// ChatOSS export bundle (so the caller can show a friendly error).
export function parseExportBundle(raw: string): ExportBundle | null {
    try {
        const parsed = JSON.parse(raw) as Partial<ExportBundle>;
        if (parsed && typeof parsed === 'object' && parsed.domains && typeof parsed.domains === 'object') {
            return parsed as ExportBundle;
        }
    } catch {
        // not JSON
    }
    return null;
}

const countArray = (domains: ExportBundle['domains'], file: string, key: string): number => {
    const value = domains?.[file]?.[key];
    return Array.isArray(value) ? value.length : 0;
};

// Count the importable items per domain (for the confirmation dialog).
export function summarizeBundle(bundle: ExportBundle): ImportCounts {
    const d = bundle.domains ?? {};
    const chats = countArray(d, 'chat.json', 'conversations');
    const boards = countArray(d, 'kanban-boards.json', 'boards');
    const kanbanChats = countArray(d, 'kanban-chats.json', 'conversations');
    const codeChats = countArray(d, 'code-chats.json', 'conversations');
    return { chats, boards, kanbanChats, codeChats, total: chats + boards + kanbanChats + codeChats };
}

const itemId = (item: unknown): string | null => {
    const id = (item as { id?: unknown })?.id;
    return typeof id === 'string' ? id : null;
};

// Merge a bundle into the store, additively: only items whose id isn't already
// present are written, so local data is never overwritten and re-importing the
// same bundle is a no-op. The caller reloads the window afterward so every store
// re-hydrates from the now-merged SQLite content.
export async function applyImportBundle(bundle: ExportBundle): Promise<void> {
    for (const { file, parts } of CONTENT_FILES) {
        const obj = bundle.domains?.[file];
        if (!obj || typeof obj !== 'object') continue;
        for (const part of parts) {
            const incoming = obj[part.key];
            if (!Array.isArray(incoming) || incoming.length === 0) continue;
            if (hasDesktopBridge()) {
                const existing = new Set(
                    (await dbList(part.domain))
                        .map(safeParse)
                        .map((meta) => (meta ? itemId(meta) : null))
                        .filter((id): id is string => id !== null),
                );
                const added = incoming.filter((item) => {
                    const id = itemId(item);
                    return id !== null && !existing.has(id);
                });
                if (added.length > 0) {
                    await dbBulkUpsert(
                        part.domain,
                        added.map((item) => ({ id: itemId(item)!, data: JSON.stringify(item) })),
                    );
                }
            } else {
                // Browser preview: legacy additive merge into localStorage.
                const existing = readLocalArray(part.lsKey);
                const seen = new Set(existing.map(itemId).filter((id): id is string => id !== null));
                const added = incoming.filter((item) => {
                    const id = itemId(item);
                    return id !== null && !seen.has(id);
                });
                if (added.length > 0) {
                    try {
                        localStorage.setItem(part.lsKey, JSON.stringify([...existing, ...added]));
                    } catch {
                        // over quota — desktop uses SQLite; the preview is best-effort
                    }
                }
            }
        }
    }
}
