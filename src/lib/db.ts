// The SQLite content store — JS side. Replaces the localStorage + JSON-file-backup
// persistence (lib/appData.ts, now deleted) with per-row SQLite writes and lazy
// loading, so the app scales past 1GB of conversation data:
//
//   • WRITE: the old model re-serialized and re-wrote the ENTIRE store (every
//     conversation) on every save. The domain savers here diff by object identity
//     (React preserves untouched conversation objects by reference) and upsert
//     ONLY the changed rows — a streamed token re-writes one conversation.
//   • MEMORY: the old model loaded every conversation into React state at startup.
//     preload() now loads sidebar METADATA only (db_list); a conversation's
//     messages load when it's opened (loadFullItem) and are cached in state.
//   • The WebKit ~5MB localStorage quota — the repeated 2026-07-02 data-loss
//     cause — is out of the content path entirely. localStorage keeps only
//     small UI/settings keys.
//
// Layout mirrors the old appData.ts flow: main.tsx awaits initContentStore()
// before render; every store's useState initializer reads getPreloadedContent()
// synchronously; every save goes through a domain saver. Off-desktop (browser
// preview, no Tauri bridge) all of this no-ops and the stores fall back to
// localStorage exactly as before.

import {
    dbBulkUpsert,
    dbDelete,
    dbGet,
    dbGetAll,
    dbGetFlag,
    dbGetTail,
    dbList,
    dbPatchMeta,
    dbSetFlag,
    dbUpsert,
    dbUpsertMessages,
    hasDesktopBridge,
    readAppData,
    readSafeData,
    writeSafeData,
} from './desktop';
import { TAIL_MAX_BYTES, TAIL_MAX_MESSAGES, parseTailSnapshot, type TailSnapshot } from './tailPreview';
import { createThrottledSave, type ThrottledSave } from './throttleSave';
import { windowLabel } from './windowRole';

// ── Domains ───────────────────────────────────────────────────────────────────
// One SQLite domain per content collection. The *_KEY constants are the legacy
// localStorage keys — still used by the one-time migration and the browser preview.
export const DOMAIN_CHAT = 'chat';
export const DOMAIN_CHAT_FOLDERS = 'chat_folders';
export const DOMAIN_KANBAN_BOARDS = 'kanban_boards';
export const DOMAIN_KANBAN_FOLDERS = 'kanban_folders';
// Spaces — user-named groups of projects (sidebar filter bubbles). Small like
// folders (no message payloads), so eager; see useKanbanStore.ts.
export const DOMAIN_KANBAN_SPACES = 'kanban_spaces';
export const DOMAIN_KANBAN_CHATS = 'kanban_chats';
export const DOMAIN_CODE_CHATS = 'code_chats';
export const DOMAIN_CREATE_CHATS = 'create_chats';
// Remix conversations — the Code section's Remix tab / the per-app remix
// drawer. Same shape as code/create chats; a separate domain so the three
// views' conversations never mix in the sidebar.
export const DOMAIN_REMIX_CHATS = 'remix_chats';
export const DOMAIN_MODELS_CHATS = 'models_chats';
export const DOMAIN_CONNECT_CHATS = 'connect_chats';
export const DOMAIN_AUTO_CHATS = 'auto_chats';
export const DOMAIN_AUTOMATIONS = 'automations';
// Background-task scheduling state (per app×task: nextRunAt + runs history).
// Small metadata like automations → eager (the scheduler needs it all at startup).
export const DOMAIN_BACKGROUND_TASKS = 'background_tasks';

// Conversation domains hold items with a heavy `messages` array → lazily stubbed.
const CONVERSATION_DOMAINS = [
    DOMAIN_CHAT,
    DOMAIN_KANBAN_CHATS,
    DOMAIN_CODE_CHATS,
    DOMAIN_CREATE_CHATS,
    DOMAIN_REMIX_CHATS,
    DOMAIN_MODELS_CHATS,
    DOMAIN_CONNECT_CHATS,
    DOMAIN_AUTO_CHATS,
];
// Eager domains are structurally small (boards/folders) AND must be fully in
// memory: the Kanban tool executor deep-clones kanban.boards synchronously.
// Automations are small too (runs are metadata, not transcripts) and the Auto
// scheduler needs them all at startup.
const EAGER_DOMAINS = [
    DOMAIN_CHAT_FOLDERS,
    DOMAIN_KANBAN_BOARDS,
    DOMAIN_KANBAN_FOLDERS,
    DOMAIN_KANBAN_SPACES,
    DOMAIN_AUTOMATIONS,
    DOMAIN_BACKGROUND_TASKS,
];

// Every lazily-loadable item carries these RUNTIME-ONLY fields in React state:
// `messagesLoaded: false` marks a sidebar stub (metadata only, `messages: []`);
// absent/true means the messages are real. `messageCount` comes from the row's
// meta so UI logic (e.g. the prune-empty-chats effect) can tell a stub with
// content from a genuinely empty conversation. Rust strips both before storing.
export interface LazyLoadable {
    messagesLoaded?: boolean;
    messageCount?: number;
}

/** True when an item's `messages` array is real (not a lazy sidebar stub). */
export const isItemLoaded = (item: LazyLoadable): boolean => item.messagesLoaded !== false;

// ── Preload cache ─────────────────────────────────────────────────────────────
// Filled by initContentStore() before render; read synchronously by every store's
// useState initializer (the same pattern as the old contentCache).
const preloaded = new Map<string, unknown[]>();

export const getPreloadedContent = (domain: string): unknown[] | null => preloaded.get(domain) ?? null;

const safeParse = (raw: string): Record<string, unknown> | null => {
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
        return null;
    }
};

// ── Domain savers (dirty diff → per-row writes) ──────────────────────────────
// Per domain: a baseline Map of the last-persisted object per id. On commit,
// items whose reference changed are upserted (or meta-patched, for stubs — a
// stub upsert would wipe the row's messages); ids that vanished are deleted.
// Commits are chained per domain so writes can never land out of order (two
// async invokes may complete in reverse; a stale upsert must not beat a newer one).
const baselines = new Map<string, Map<string, unknown>>();
const savers = new Map<string, ThrottledSave<readonly unknown[]>>();
const saverChains = new Map<string, Promise<void>>();

const logDbError = (err: unknown): void => {
    console.error('[chatoss] content db write failed:', err);
};

const itemId = (item: unknown): string | null => {
    const id = (item as { id?: unknown })?.id;
    return typeof id === 'string' ? id : null;
};

// Strip the runtime lazy-loading fields before persisting (Rust strips them too —
// defense-in-depth so they can never reach stored data).
const stripForUpsert = (item: unknown): Record<string, unknown> => {
    const { messagesLoaded: _ml, messageCount: _mc, ...rest } = item as Record<string, unknown>;
    return rest;
};

// A stub's persistable fields: everything except messages + the runtime flags.
const stripForPatch = (item: unknown): Record<string, unknown> => {
    const { messages: _m, messagesLoaded: _ml, messageCount: _mc, ...rest } = item as Record<string, unknown>;
    return rest;
};

const seedBaseline = (domain: string, items: readonly unknown[]): void => {
    const baseline = new Map<string, unknown>();
    for (const item of items) {
        const id = itemId(item);
        if (id) baseline.set(id, item);
    }
    baselines.set(domain, baseline);
};

// ── Message-level diff (RC-1) ────────────────────────────────────────────────
// The engines update conversations immutably: a streamed token replaces the
// conversation object AND its messages array, but the message OBJECTS keep
// their references except the one being streamed. So a reference diff finds the
// changed messages without re-serializing the whole thread — the 9.8MB
// conversation that froze the app on every streaming flush now costs one small
// row write per token batch.

interface MessageDiff {
    /** Only the changed messages ({seq, role, content = full message JSON}). */
    changed: Array<{ seq: number; role: string; content: string }>;
    /** The new total message count. */
    total: number;
}

/** Diff two messages arrays by reference. Returns null when a full upsert is
 *  the right call (no baseline, the thread shrank, or too much changed). */
export const diffMessages = (prev: unknown, next: unknown): MessageDiff | null => {
    const prevMsgs = (prev as { messages?: unknown })?.messages;
    const nextMsgs = (next as { messages?: unknown })?.messages;
    if (!Array.isArray(nextMsgs)) return null;
    if (!Array.isArray(prevMsgs) || prevMsgs.length > nextMsgs.length) return null;
    const changed: MessageDiff['changed'] = [];
    for (let i = 0; i < nextMsgs.length; i += 1) {
        if (i >= prevMsgs.length || prevMsgs[i] !== nextMsgs[i]) {
            const msg = nextMsgs[i] as { role?: unknown };
            changed.push({
                seq: i,
                role: typeof msg?.role === 'string' ? msg.role : 'assistant',
                content: JSON.stringify(nextMsgs[i]),
            });
        }
    }
    // A bulk rewrite (edit-and-resend of an old turn, a big import) is cheaper
    // as one full upsert than as many single-row writes: fall back when more
    // than 2 rows changed AND more than half the thread changed.
    if (changed.length > 2 && changed.length > Math.floor(nextMsgs.length / 2)) return null;
    return { changed, total: nextMsgs.length };
};

const commitDomain = (domain: string, items: readonly unknown[]): void => {
    // The epoch at SNAPSHOT time — `items` is frozen now, but the diff below runs
    // later on the chain. Ids a reconcile touches in between are skipped (see the
    // stale-snapshot guard above): the remote version already won in React state.
    const epochAtCapture = domainEpochs.get(domain) ?? 0;
    const prev = saverChains.get(domain) ?? Promise.resolve();
    const next = prev.then(async () => {
        const baseline = baselines.get(domain) ?? new Map<string, unknown>();
        baselines.set(domain, baseline);
        const currentIds = new Set<string>();
        const writes: Array<Promise<unknown>> = [];
        // Ids actually written this commit — the payload of the cross-window
        // content-changed event broadcast once the writes settle.
        const upserted: string[] = [];
        const deleted: string[] = [];
        for (const item of items) {
            const id = itemId(item);
            if (!id) continue;
            currentIds.add(id);
            // Reconciled after this snapshot was taken → the snapshot's copy is
            // stale; writing it would resurrect a remote delete or clobber a
            // remote edit. Skip — state already holds the reconciled version.
            if (touchedSince(domain, id, epochAtCapture)) continue;
            const prevItem = baseline.get(id);
            if (prevItem === item) continue;
            const isStub = (item as LazyLoadable).messagesLoaded === false;
            if (isStub) {
                writes.push(dbPatchMeta(domain, id, JSON.stringify(stripForPatch(item))).catch(logDbError));
            } else {
                // RC-1: when only a few messages changed (the streaming case),
                // send ONLY those rows — never re-serialize the whole thread.
                const diff = diffMessages(prevItem, item);
                if (diff) {
                    writes.push(
                        dbUpsertMessages(domain, id, JSON.stringify(stripForPatch(item)), diff.changed, diff.total).catch(
                            logDbError,
                        ),
                    );
                } else {
                    writes.push(dbUpsert(domain, id, JSON.stringify(stripForUpsert(item))).catch(logDbError));
                }
            }
            upserted.push(id);
            baseline.set(id, item);
        }
        for (const id of [...baseline.keys()]) {
            if (!currentIds.has(id)) {
                // A row a reconcile INSERTED after this snapshot isn't in the stale
                // array — deleting it would undo the other window's write.
                if (touchedSince(domain, id, epochAtCapture)) continue;
                baseline.delete(id);
                writes.push(dbDelete(domain, id).catch(logDbError));
                deleted.push(id);
            }
        }
        await Promise.all(writes);
        // Announce the settled write to OTHER windows so they reload these rows
        // and reseed their baselines (Phase 4 increment ②). Emitted AFTER the
        // awaited writes so a receiver reads post-write state. No-op off-desktop.
        if (upserted.length > 0 || deleted.length > 0) {
            emitContentChanged(domain, upserted, deleted);
        }
    });
    saverChains.set(domain, next);
};

// ── Cross-window content sync (Phase 4 increment ② — event-bus invalidation) ──
// After a domain commit settles, the writer broadcasts `content-changed`; every
// OTHER window reloads the affected rows into its stores and reseeds its
// per-window baselines with the SAME object references it put into React state,
// so a receiver's own next save can't re-clobber (identity-equal → skipped) and
// a remote delete isn't resurrected. See docs/native-surfaces-phase4-*.md §A4.

interface ContentChangedEvent {
    domain: string;
    upserted: string[];
    deleted: string[];
    source: string; // the origin window's label — receivers skip their own
}

type ContentChangedHandler = (upserted: string[], deleted: string[]) => void;

const contentChangedHandlers = new Map<string, Set<ContentChangedHandler>>();
let contentListenerStarted = false;

const emitContentChanged = (domain: string, upserted: string[], deleted: string[]): void => {
    if (!hasDesktopBridge()) return;
    void import('@tauri-apps/api/event')
        .then(({ emit }) =>
            emit('content-changed', {
                domain,
                upserted,
                deleted,
                source: windowLabel(),
            } satisfies ContentChangedEvent),
        )
        .catch(() => {
            // best-effort notification; a missed emit only delays a cross-window refresh
        });
};

// One global listener for the whole app (registered on first subscribe), fanning
// out to the per-domain handlers and SKIPPING events this window emitted itself.
const ensureContentListener = (): void => {
    if (contentListenerStarted || !hasDesktopBridge()) return;
    contentListenerStarted = true;
    void import('@tauri-apps/api/event')
        .then(({ listen }) =>
            listen<ContentChangedEvent>('content-changed', (event) => {
                const payload = event.payload;
                if (!payload || payload.source === windowLabel()) return; // our own write
                const handlers = contentChangedHandlers.get(payload.domain);
                if (!handlers || handlers.size === 0) return;
                for (const handler of handlers) {
                    handler(payload.upserted ?? [], payload.deleted ?? []);
                }
            }),
        )
        .catch(() => {});
};

/** Subscribe to cross-window content changes for one domain. Returns an
 *  unsubscribe. Off-desktop this registers the handler but no events ever fire. */
export function subscribeContentChanged(domain: string, handler: ContentChangedHandler): () => void {
    ensureContentListener();
    let set = contentChangedHandlers.get(domain);
    if (!set) {
        set = new Set();
        contentChangedHandlers.set(domain, set);
    }
    set.add(handler);
    return () => {
        set?.delete(handler);
    };
}

// ── Stale-snapshot guard ─────────────────────────────────────────────────────
// commitDomain captures its `items` array at CALL time but executes later on the
// chain. A cross-window reconcile landing in between mutates the shared baseline,
// so that stale snapshot would mis-diff: a row the reconcile DELETED reads as
// "new" (resurrected — db_patch_meta even re-creates the SQLite row), a row it
// REPLACED could be re-upserted stale (permanently clobbering the other window's
// edit), and a row it INSERTED reads as absent (wrongly deleted). Every reconcile
// therefore bumps the domain's epoch and records the ids it touched; a commit
// captured at an older epoch SKIPS those ids in both diff loops. The remote
// version already won in React state, so skipping matches state — and any
// surviving local edits re-commit with a fresh epoch on the post-reconcile
// render (useDbPersist re-fires on the state identity change).
const domainEpochs = new Map<string, number>();
const reconcileTouches = new Map<string, Map<string, number>>();

const bumpDomainEpoch = (domain: string): number => {
    const next = (domainEpochs.get(domain) ?? 0) + 1;
    domainEpochs.set(domain, next);
    return next;
};

const recordReconcileTouch = (domain: string, id: string, epoch: number): void => {
    let touches = reconcileTouches.get(domain);
    if (!touches) {
        touches = new Map<string, number>();
        reconcileTouches.set(domain, touches);
    }
    touches.set(id, epoch);
};

/** Was `id` touched by a reconcile AFTER a commit captured its snapshot? */
const touchedSince = (domain: string, id: string, epochAtCapture: number): boolean => {
    const touched = reconcileTouches.get(domain)?.get(id);
    return touched !== undefined && touched > epochAtCapture;
};

/** Run an async task serialized through a domain's saver chain, so it can't
 *  interleave a concurrent local commit (both go through saverChains[domain]).
 *  Used by the cross-window reconcile so its baseline reseeds happen between,
 *  never during, this window's own dirty-diff commits. */
export function runInDomainChain(domain: string, task: () => Promise<void>): Promise<void> {
    const prev = saverChains.get(domain) ?? Promise.resolve();
    const next = prev.then(task).catch(logDbError);
    saverChains.set(domain, next);
    return next;
}

/** Reseed specific baseline entries with the EXACT object references now held in
 *  React state, so this window's next dirty-diff commit sees them as clean
 *  (baseline.get(id) === item → skipped) instead of re-uploading what it just
 *  received from another window. */
export function reseedBaselineEntries(domain: string, items: readonly unknown[]): void {
    const baseline = baselines.get(domain) ?? new Map<string, unknown>();
    baselines.set(domain, baseline);
    for (const item of items) {
        const id = itemId(item);
        if (id) baseline.set(id, item);
    }
}

/** The saver's last-persisted object for `id` — for diagnostics and tests. Never mutate it. */
export const baselineOf = (domain: string, id: string): unknown => baselines.get(domain)?.get(id);

/**
 * A lazy stub has just HYDRATED (its messages were read from disk): decide what the saver's NEXT
 * diff compares it against.
 *
 * The baseline for a stub is the stub itself (`messages: []`), so without this the first save after
 * hydration reads as "N new messages" and re-uploads the ENTIRE transcript — a 20MB JSON.stringify,
 * a 20MB invoke and a row-by-row compare in Rust — just because a chat was opened. The messages
 * that were read ARE what is stored, so they belong in the baseline.
 *
 * But the baseline must stay exactly "what is on disk", and the META on disk can differ from the
 * hydrated object's: an unread dot cleared, a pin, a rename, `lastClickedAt` — all stamped on the
 * stub while the saver was throttled (another chat streaming), and not yet written. Re-baselining
 * on the hydrated object itself would mark those as persisted and they would never be saved.
 * So: when the meta is unchanged the hydrated object IS the baseline (nothing to write); when it
 * moved, the baseline is "the meta as last persisted + the messages just read", which makes the
 * next diff find NO message rows changed and write only the meta (a cheap `db_upsert_messages`
 * with no rows).
 *
 * The CALLER guarantees `item.messages` are exactly the messages that were read. A stub with no
 * baseline entry (never persisted by this window) is left alone — the saver's normal full path
 * then runs, which is always safe.
 */
export function rebaseHydratedEntry(domain: string, item: { id: string; messages: readonly unknown[] }): void {
    const baseline = baselines.get(domain);
    const persisted = baseline?.get(item.id) as Record<string, unknown> | undefined;
    if (!baseline || !persisted) return;
    if (JSON.stringify(stripForPatch(persisted)) === JSON.stringify(stripForPatch(item))) {
        baseline.set(item.id, item);
        return;
    }
    baseline.set(item.id, { ...persisted, messages: item.messages, messagesLoaded: true });
}

/** Drop baseline entries for ids removed in another window, so this window's next
 *  commit neither re-deletes them (already gone) nor resurrects them. */
export function dropBaselineEntries(domain: string, ids: readonly string[]): void {
    const baseline = baselines.get(domain);
    if (!baseline) return;
    for (const id of ids) baseline.delete(id);
}

/** Build a lazy sidebar STUB from a full row (messages stripped, count preserved)
 *  — the memory model for conversation domains: only the open/active conversation
 *  keeps its messages in state; everything else is a stub until opened. */
const stubFromFull = (full: Record<string, unknown> & LazyLoadable): Record<string, unknown> & LazyLoadable => {
    const { messages, messageCount: _mc, messagesLoaded: _ml, ...rest } = full as Record<string, unknown> & {
        messages?: unknown[];
    };
    const messageCount = Array.isArray(messages)
        ? messages.length
        : typeof full.messageCount === 'number'
          ? full.messageCount
          : 0;
    return { ...rest, messages: [], messagesLoaded: false, messageCount };
};

/** Callbacks + policy a store passes to reconcile a cross-window content change. */
export interface ReconcileOpts<T> {
    /** The store's setState (functional form). */
    setItems: (updater: (prev: T[]) => T[]) => void;
    /** Lazy-stub domain (conversations): keep non-loaded items as stubs. */
    lazy?: boolean;
    /** True when this window is ACTIVELY streaming id — skip its full-row replace
     *  (the local, mid-stream copy is newer; its own throttled saves broadcast out). */
    isLocallyHot?: (id: string) => boolean;
}

/** Fold a remote content change into this window's store + baselines. Serialized
 *  through the domain's saver chain. For each deleted id: remove from state + drop
 *  its baseline. For each upserted id: reload the row and merge it in, keeping
 *  lazy domains as stubs unless the local copy is already fully loaded, then
 *  reseed the baseline with the exact object placed into state. */
export function reconcileDomainChange<T extends { id: string }>(
    domain: string,
    upserted: readonly string[],
    deleted: readonly string[],
    opts: ReconcileOpts<T>,
): Promise<void> {
    return runInDomainChain(domain, async () => {
        // Bump the domain epoch + record every id this reconcile touches, so a
        // local commit whose array snapshot PRE-dates this reconcile skips them
        // (the stale-snapshot guard in commitDomain) instead of resurrecting a
        // delete / clobbering a remote edit / deleting a remote insert.
        const epoch = bumpDomainEpoch(domain);
        if (deleted.length > 0) {
            for (const id of deleted) recordReconcileTouch(domain, id, epoch);
            dropBaselineEntries(domain, deleted);
            const gone = new Set(deleted);
            opts.setItems((prev) => (prev.some((it) => gone.has(it.id)) ? prev.filter((it) => !gone.has(it.id)) : prev));
        }
        for (const id of upserted) {
            if (opts.isLocallyHot?.(id)) continue; // local stream wins
            recordReconcileTouch(domain, id, epoch);
            const full = await loadFullItem<Record<string, unknown>>(domain, id);
            if (!full) continue;
            // Candidate shapes, built ONCE outside the setState updater so both
            // selecting between them and reseeding the baseline always use a
            // stable reference even if React re-invokes the updater (StrictMode).
            let stub: T | null = null;
            let loaded: T;
            if (opts.lazy) {
                stub = stubFromFull(full) as unknown as T;
                loaded = full as unknown as T; // full messages, messagesLoaded: true
            } else {
                // Eager domains carry no messages; drop the runtime lazy flag
                // loadFullItem adds so the stored object matches its own type.
                const { messagesLoaded: _ml, ...rest } = full;
                loaded = rest as unknown as T;
            }
            opts.setItems((prev) => {
                const idx = prev.findIndex((it) => it.id === id);
                const existing = idx >= 0 ? prev[idx] : null;
                // Keep a lazy item as a stub unless this window already has it
                // fully loaded (e.g. the open conversation) — then take the full row.
                const keepStub = opts.lazy && !(existing && isItemLoaded(existing as LazyLoadable));
                const nextItem = keepStub ? (stub as T) : loaded;
                reseedBaselineEntries(domain, [nextItem]);
                if (idx >= 0) {
                    const copy = prev.slice();
                    copy[idx] = nextItem;
                    return copy;
                }
                return [nextItem, ...prev];
            });
        }
    });
}

/** Persist a domain's current items. Coalesces to ~400ms while `streaming`
 *  (per-token state changes — the RC-1 debounce window), writes immediately
 *  otherwise — the same policy as the old useStreamingPersist, but writing
 *  only the DIRTY rows (and, for conversations, only the CHANGED messages). */
export function saveDomain(domain: string, items: readonly unknown[], streaming: boolean): void {
    if (!hasDesktopBridge()) return;
    let saver = savers.get(domain);
    if (!saver) {
        saver = createThrottledSave<readonly unknown[]>((value) => commitDomain(domain, value), 400);
        savers.set(domain, saver);
    }
    if (streaming) saver.save(items);
    else saver.flush(items);
}

/** Flush every throttled domain save and resolve once all writes have actually
 *  reached SQLite (settled). The quit handshake awaits this before acking Rust. */
export async function flushDbWrites(): Promise<void> {
    for (const saver of savers.values()) saver.flushPending();
    await Promise.allSettled([...saverChains.values()]);
}

// ── Lazy loading ─────────────────────────────────────────────────────────────

/** Load one item's full JSON (messages included) from SQLite. Returns null when
 *  the row is missing or off-desktop. The result carries `messagesLoaded: true`. */
export async function loadFullItem<T>(domain: string, id: string): Promise<(T & LazyLoadable) | null> {
    if (!hasDesktopBridge()) return null;
    try {
        const raw = await dbGet(domain, id);
        if (!raw) return null;
        const parsed = safeParse(raw);
        if (!parsed) return null;
        return { ...(parsed as T), messagesLoaded: true };
    } catch (err) {
        console.error(`[chatoss] failed to load ${domain}/${id}:`, err);
        return null;
    }
}

/** Read ONLY the newest few messages of one conversation — the instant first paint of a
 *  long chat while `loadFullItem` is still reading the rest. DISPLAY ONLY: the result
 *  never becomes `conversation.messages` and is never persisted (see lib/tailPreview.ts).
 *  Returns null when the row is missing, has nothing to preview, or off-desktop — the
 *  caller then simply waits for the full read, exactly as before. */
export async function loadTailItem(domain: string, id: string): Promise<TailSnapshot | null> {
    if (!hasDesktopBridge()) return null;
    try {
        return parseTailSnapshot(await dbGetTail(domain, id, TAIL_MAX_MESSAGES, TAIL_MAX_BYTES));
    } catch (err) {
        console.error(`[chatoss] failed to load the tail of ${domain}/${id}:`, err);
        return null;
    }
}

// The tails read at boot, one per conversation domain: the newest conversation of each
// section (its default-active chat). Sync-readable by the engines' useState initializers
// so the first render already paints a long chat's end — see preloadDomains.
const preloadedTails = new Map<string, Map<string, TailSnapshot>>();

/** The boot-time tail of `domain`'s conversation `id`, when one was read. */
export const getPreloadedTail = (domain: string, id: string): TailSnapshot | null =>
    preloadedTails.get(domain)?.get(id) ?? null;

// ── One-time migration (JSON backups + localStorage → SQLite) ────────────────
// Runs when the `content_migrated` flag is absent. Sources: the legacy
// localStorage content keys + the App Support JSON backups (Documents backups
// are read ONLY if App Support has nothing — reading Documents can trigger the
// macOS TCC prompt, which this whole migration exists to eliminate). Each id's
// richest copy wins (mergeById below — more messages > more content > newer),
// and rows already in SQLite are only overwritten by a RICHER source copy, so a
// re-run after a mid-migration crash can never clobber post-migration edits.
// The source JSON files are frozen as Backups/pre-sqlite-<date>-<file> and the
// originals left untouched — rolling back to a pre-SQLite build just works.
const MIGRATION_FLAG = 'content_migrated';

export interface SourcePart {
    key: string; // array key inside the backup file object
    domain: string;
    lsKey: string; // legacy localStorage key
}

// Shared by the migration here AND the File → Export/Import bundle (exportBundle.ts):
// which backup/bundle FILE holds which domain's array under which key. The file
// names double as the bundle's domain keys, so old exports import unchanged.
export const CONTENT_FILES: Array<{ file: string; parts: SourcePart[] }> = [
    {
        file: 'chat.json',
        parts: [
            { key: 'conversations', domain: DOMAIN_CHAT, lsKey: 'chatoss.conversations.v1' },
            { key: 'folders', domain: DOMAIN_CHAT_FOLDERS, lsKey: 'chatoss.folders.v1' },
        ],
    },
    {
        file: 'kanban-boards.json',
        parts: [
            { key: 'boards', domain: DOMAIN_KANBAN_BOARDS, lsKey: 'chatoss.kanban.boards.v1' },
            { key: 'projectFolders', domain: DOMAIN_KANBAN_FOLDERS, lsKey: 'chatoss.kanban.folders.v1' },
            // Spaces ride in the same bundle file (they group boards). Absent in
            // old exports/imports — every consumer Array.isArray-guards, so a
            // missing key is just an empty part.
            { key: 'spaces', domain: DOMAIN_KANBAN_SPACES, lsKey: 'chatoss.kanban.spaces.v1' },
        ],
    },
    {
        file: 'kanban-chats.json',
        parts: [{ key: 'conversations', domain: DOMAIN_KANBAN_CHATS, lsKey: 'chatoss.kanban.chats.v1' }],
    },
    {
        file: 'code-chats.json',
        parts: [{ key: 'conversations', domain: DOMAIN_CODE_CHATS, lsKey: 'chatoss.code.chats.v1' }],
    },
    {
        file: 'create-chats.json',
        parts: [{ key: 'conversations', domain: DOMAIN_CREATE_CHATS, lsKey: 'chatoss.create.chats.v1' }],
    },
    {
        file: 'models-chats.json',
        parts: [{ key: 'conversations', domain: DOMAIN_MODELS_CHATS, lsKey: 'chatoss.models.chats.v1' }],
    },
    {
        file: 'connect-chats.json',
        parts: [{ key: 'conversations', domain: DOMAIN_CONNECT_CHATS, lsKey: 'chatoss.connect.chats.v1' }],
    },
    {
        file: 'auto-chats.json',
        parts: [{ key: 'conversations', domain: DOMAIN_AUTO_CHATS, lsKey: 'chatoss.auto.chats.v1' }],
    },
    {
        file: 'automations.json',
        parts: [{ key: 'automations', domain: DOMAIN_AUTOMATIONS, lsKey: 'chatoss.auto.automations.v1' }],
    },
];

// ── Richest-wins merge helpers (moved verbatim from the old appData.ts) ──────
// Two copies of a conversation are compared by message count, then total message
// content length, then updatedAt — so a truncated copy (e.g. localStorage that
// lost a WKWebView tail write) never beats a complete one on timestamp alone.
const itemTs = (x: unknown): number => {
    const t = (x as { updatedAt?: unknown })?.updatedAt;
    return typeof t === 'number' ? t : 0;
};
const itemMsgCount = (x: unknown): number => {
    const m = (x as { messages?: unknown })?.messages;
    return Array.isArray(m) ? m.length : 0;
};
const itemContentLen = (x: unknown): number => {
    const m = (x as { messages?: unknown })?.messages;
    if (!Array.isArray(m)) return 0;
    let total = 0;
    for (const msg of m) {
        const c = (msg as { content?: unknown })?.content;
        if (typeof c === 'string') total += c.length;
    }
    return total;
};

const pickRicher = (cur: unknown, item: unknown): unknown => {
    const curMsgs = itemMsgCount(cur);
    const itemMsgs = itemMsgCount(item);
    if (itemMsgs > curMsgs) return item;
    if (curMsgs > itemMsgs) return cur;

    const curLen = itemContentLen(cur);
    const itemLen = itemContentLen(item);
    if (itemLen > curLen) return item;
    if (curLen > itemLen) return cur;

    return itemTs(item) > itemTs(cur) ? item : cur;
};

export function mergeById(current: unknown[], backup: unknown[]): { merged: unknown[]; changed: boolean } {
    const winner = new Map<string, unknown>();
    for (const item of current) {
        const id = itemId(item);
        if (id) winner.set(id, item);
    }
    let changed = false;
    for (const item of backup) {
        const id = itemId(item);
        if (!id) continue;
        const cur = winner.get(id);
        if (cur === undefined) {
            winner.set(id, item);
            changed = true;
            continue;
        }
        const best = pickRicher(cur, item);
        if (best !== cur) {
            winner.set(id, best);
            changed = true;
        }
    }
    const merged: unknown[] = [];
    const emitted = new Set<string>();
    for (const item of current) {
        const id = itemId(item);
        if (id) {
            merged.push(winner.get(id));
            emitted.add(id);
        } else {
            merged.push(item);
        }
    }
    for (const item of backup) {
        const id = itemId(item);
        if (id && !emitted.has(id)) {
            merged.push(winner.get(id));
            emitted.add(id);
        }
    }
    return { merged, changed };
}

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

// True when the source copy should replace what's already in SQLite (only
// relevant on a re-run after a mid-migration crash; the first run sees an empty
// table). Compares against the row META (messageCount + updatedAt).
const sourceIsRicher = (source: unknown, existingMeta: Record<string, unknown>): boolean => {
    const srcMsgs = itemMsgCount(source);
    const dbMsgs = typeof existingMeta.messageCount === 'number' ? existingMeta.messageCount : 0;
    if (srcMsgs !== dbMsgs) return srcMsgs > dbMsgs;
    const dbTs = typeof existingMeta.updatedAt === 'number' ? existingMeta.updatedAt : 0;
    return itemTs(source) > dbTs;
};

async function migrateIfNeeded(): Promise<void> {
    const flag = await dbGetFlag(MIGRATION_FLAG);
    if (flag) return;

    // Read the backup files: App Support first (never TCC-gated). Documents is a
    // LAST-resort fallback for a pre-App-Support-era install — and only when
    // legacy localStorage content proves this machine ran such a build. A FRESH
    // install must never touch Documents: read_app_data creates ~/Documents/ChatOSS,
    // which triggers the macOS permission prompt this migration exists to eliminate.
    const backupRaws = new Map<string, string>();
    for (const { file } of CONTENT_FILES) {
        const raw = await readSafeData(`Backups/${file}`).catch(() => null);
        if (raw) backupRaws.set(file, raw);
    }
    const hasLegacyLocalContent = CONTENT_FILES.some(({ parts }) =>
        parts.some((part) => {
            try {
                return localStorage.getItem(part.lsKey) !== null;
            } catch {
                return false;
            }
        }),
    );
    if (backupRaws.size === 0 && hasLegacyLocalContent) {
        for (const { file } of CONTENT_FILES) {
            const raw = await readAppData(`Backups/${file}`).catch(() => null);
            if (raw) backupRaws.set(file, raw);
        }
    }

    // Freeze the pre-migration sources FIRST (never delete/modify the originals).
    const stamp = new Date().toISOString().slice(0, 10);
    for (const [file, raw] of backupRaws) {
        await writeSafeData(`Backups/pre-sqlite-${stamp}-${file}`, raw).catch(() => {});
    }

    let migratedAnything = false;
    for (const { file, parts } of CONTENT_FILES) {
        const backupObj = backupRaws.has(file) ? safeParse(backupRaws.get(file)!) : null;
        for (const part of parts) {
            const backupArr = Array.isArray(backupObj?.[part.key]) ? (backupObj![part.key] as unknown[]) : [];
            const lsArr = readLocalArray(part.lsKey);
            const { merged } = mergeById(lsArr, backupArr);
            const candidates = merged.filter((item) => itemId(item) !== null);
            if (candidates.length === 0) continue;

            // Skip ids whose SQLite row is already at least as rich (re-run safety).
            const existingMetas = new Map<string, Record<string, unknown>>();
            for (const raw of await dbList(part.domain)) {
                const meta = safeParse(raw);
                const id = meta ? itemId(meta) : null;
                if (meta && id) existingMetas.set(id, meta);
            }
            const toWrite = candidates.filter((item) => {
                const existing = existingMetas.get(itemId(item)!);
                return !existing || sourceIsRicher(item, existing);
            });
            if (toWrite.length > 0) {
                await dbBulkUpsert(
                    part.domain,
                    toWrite.map((item) => ({ id: itemId(item)!, data: JSON.stringify(item) })),
                );
            }

            // Verify before we ever declare victory: every candidate id must now
            // have a row. A shortfall aborts (flag stays unset → retried next launch).
            const after = await dbList(part.domain);
            if (after.length < candidates.length) {
                throw new Error(
                    `migration shortfall in ${part.domain}: ${after.length} rows for ${candidates.length} items`,
                );
            }
            migratedAnything = migratedAnything || candidates.length > 0;
        }
    }

    await dbSetFlag(MIGRATION_FLAG, new Date().toISOString());
    console.info(`[chatoss] content migration complete (migrated=${migratedAnything})`);

    // Free the (likely blown) ~5MB localStorage quota: content now lives in
    // SQLite; only small UI/settings keys stay in localStorage. Safe — the data
    // is verified in SQLite AND frozen in the pre-sqlite JSON copies.
    for (const { parts } of CONTENT_FILES) {
        for (const part of parts) {
            try {
                localStorage.removeItem(part.lsKey);
            } catch {
                // ignore
            }
        }
    }
}

// ── Preload ───────────────────────────────────────────────────────────────────

async function preloadDomains(): Promise<void> {
    // The conversation domains are independent, so list + tail them CONCURRENTLY — the
    // boot cost is one round trip, not eight in a row.
    await Promise.all(
        CONVERSATION_DOMAINS.map(async (domain) => {
            const metas = (await dbList(domain)).map(safeParse).filter((m): m is Record<string, unknown> => m !== null);
            const items: unknown[] = metas.map((meta) => ({ ...meta, messages: [], messagesLoaded: false }));
            // The newest conversation (db_list orders by updated_at DESC) is each section's
            // default-active chat, so it must paint at once — but NOT by reading it whole.
            // That read used to sit here, serialized per domain and BEFORE first render, so a
            // newest chat of tens of MB left the whole window blank for seconds on launch.
            // Now its stub stays a stub and only its TAIL is read (display-only, a few rows);
            // the engine's open effect hydrates the rest in the background after first paint.
            const firstId = items.length > 0 ? itemId(items[0]) : null;
            if (firstId) {
                const tail = await loadTailItem(domain, firstId);
                if (tail) preloadedTails.set(domain, new Map([[firstId, tail]]));
            }
            preloaded.set(domain, items);
            seedBaseline(domain, items);
        }),
    );
    for (const domain of EAGER_DOMAINS) {
        const items = (await dbGetAll(domain))
            .map(safeParse)
            .filter((m): m is Record<string, unknown> => m !== null);
        preloaded.set(domain, items);
        seedBaseline(domain, items);
    }
}

// Migration failed (or SQLite is unavailable): keep the app usable by preloading
// full items straight from the legacy sources, in memory. Savers stay active —
// whatever they manage to write converges, and the unset migration flag retries
// the full migration next launch (richest-wins, so nothing newer is clobbered).
async function preloadFromLegacySources(): Promise<void> {
    for (const { file, parts } of CONTENT_FILES) {
        const raw =
            (await readSafeData(`Backups/${file}`).catch(() => null)) ??
            (await readAppData(`Backups/${file}`).catch(() => null));
        const backupObj = raw ? safeParse(raw) : null;
        for (const part of parts) {
            const backupArr = Array.isArray(backupObj?.[part.key]) ? (backupObj![part.key] as unknown[]) : [];
            const { merged } = mergeById(readLocalArray(part.lsKey), backupArr);
            preloaded.set(part.domain, merged);
            seedBaseline(part.domain, merged);
        }
    }
}

/** Run once in main.tsx before render: one-time migration, then preload the
 *  sidebar metadata + eager domains into the sync-readable cache. Never throws
 *  and never blocks startup beyond the (fast) SQLite reads. */
export async function initContentStore(): Promise<void> {
    if (!hasDesktopBridge()) return; // browser preview: stores use localStorage
    try {
        await migrateIfNeeded();
        await preloadDomains();
    } catch (err) {
        console.error('[chatoss] content store init failed; falling back to legacy sources:', err);
        try {
            await preloadFromLegacySources();
        } catch (fallbackErr) {
            console.error('[chatoss] legacy fallback failed too:', fallbackErr);
        }
    }
}

// ── Flush-on-teardown listeners ──────────────────────────────────────────────
// Best-effort: on any "page might be going away" signal, push pending domain
// saves into SQLite. The guaranteed path is the app-will-quit handshake in
// App.tsx, which AWAITS flushDbWrites() before acking Rust.
if (typeof window !== 'undefined') {
    const flushBestEffort = (): void => {
        void flushDbWrites();
    };
    window.addEventListener('pagehide', flushBestEffort);
    window.addEventListener('beforeunload', flushBestEffort);
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') flushBestEffort();
        });
    }
}
