// 🔴 THE ENGINE PROGRESS BUS — how an external caller watches a real engine run.
//
// WHY IT EXISTS. `com.chatoss.engine` is moving off its forked plain-JS iframe
// onto the real Code/Create engine (see lib/hostApiHandlers.ts). Its published
// contract includes a LIVE EVENT STREAM: `.aip` callers subscribe to the shared
// data key `engine.progress` and receive `token` / `thinking` / `toolCall` /
// `toolResult` / `status` / `plan` / `assistantMessage` / `done` events while a
// `runTurn` is in flight. The shipped Code `.aip` client streams those into its
// own UI, so dropping them would lose something real — and "nothing should be
// lost" is the requirement.
//
// The real engine has no callback API: it streams into its own React state and
// the UI re-renders. This module is the missing seam. It is a module-level
// singleton with `report*` / `subscribe*`, exactly like `sleepBlocker.ts`'s
// `reportSleepActivity` (already called from five places inside the engine) and
// `runStatusSync.ts` — there is no React context anywhere in this app.
//
// ════════════════════════════════════════════════════════════════════════════
// 🔴 THE TWO INVARIANTS. Both are AGENTS.md defect classes, and both are
// tested. Break either and you have degraded EVERY turn in the app to buy a
// feature almost no turn uses.
//
//   1. O(1) PER CHUNK. `reportEngineProgress` is called from the engine's
//      per-chunk `for await` loop (useChat.ts's streaming loop). It must do
//      a Map lookup and, at most, an array walk of the subscribers for ONE
//      conversation. No scanning of messages, no string building, no JSON, no
//      iteration over all conversations. (Defect class #3: "per-chunk /
//      per-poll paths must be O(1)".)
//
//   2. FREE WHEN UNOBSERVED. Almost every turn in ChatOSS has NO external
//      watcher — the user is just chatting in Code. With no subscriber for a
//      conversation, `reportEngineProgress` returns after one Map lookup and
//      allocates NOTHING. That is why the engine's call sites pass primitives
//      (a delta string) rather than building an event object: constructing the
//      envelope is the SUBSCRIBER's cost, paid only when someone is listening.
//      🔴 Do not "simplify" the signature to take a pre-built event object —
//      that moves the allocation onto the hot path of every turn.
// ════════════════════════════════════════════════════════════════════════════

/** Event kinds, matching the published `engine.progress` contract exactly. */
export type EngineProgressKind =
    | 'token'
    | 'thinking'
    | 'toolCall'
    | 'toolResult'
    | 'status'
    | 'plan'
    | 'queueTask'
    | 'assistantMessage'
    | 'ask'
    | 'modeRequest'
    | 'toolRequest'
    | 'done';

/**
 * One progress event. `conversationId` is on EVERY event, interactive ones
 * included — an app running two conversations could otherwise answer the wrong
 * one's question (a real bug the .aip docs call out).
 */
export interface EngineProgressEvent {
    kind: EngineProgressKind;
    /** The ENGINE-side conversation id. The host API maps it back to the
     *  caller's own id before publishing, so callers only ever see theirs. */
    conversationId: string;
    /** Streamed text for `token` / `thinking`. */
    text?: string;
    /** Tool name for `toolCall` / `toolResult`. */
    name?: string;
    /** Tool arguments (`toolCall`) — already-serialized, never a live object. */
    args?: string;
    /** Tool result text (`toolResult`). */
    result?: string;
    /** Human-readable status line for `status`. */
    status?: string;
    /** Plan steps for `plan`. */
    steps?: unknown;
    explanation?: string;
    /** A finished assistant message for `assistantMessage`. */
    message?: unknown;
    /** Queued-task payload for `queueTask`. */
    item?: unknown;
    /** Request id for the interactive kinds, answered via the `answer` API. */
    id?: string;
    /** Whether the run ended aborted (`done`). */
    aborted?: boolean;
    /** Rounds used (`done`). */
    rounds?: number;
}

export type EngineProgressListener = (event: EngineProgressEvent) => void;

/** conversationId → listeners. Absent key = nobody watching = the fast path. */
const listeners = new Map<string, Set<EngineProgressListener>>();

/**
 * Watch one engine conversation. Returns an unsubscribe function.
 *
 * Scoped per conversation rather than global on purpose: the hot path must not
 * have to filter, and a global bus would wake every watcher for every token of
 * every conversation.
 */
export const subscribeEngineProgress = (
    conversationId: string,
    listener: EngineProgressListener,
): (() => void) => {
    let set = listeners.get(conversationId);
    if (!set) {
        set = new Set();
        listeners.set(conversationId, set);
    }
    set.add(listener);
    return () => {
        const current = listeners.get(conversationId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) listeners.delete(conversationId);
    };
};

/**
 * 🔴 Is anyone watching? The engine's hot path calls THIS first and skips even
 * building arguments when it returns false. One Map lookup.
 */
export const isEngineProgressObserved = (conversationId: string): boolean =>
    listeners.has(conversationId);

/**
 * Publish one event. Called BY THE ENGINE.
 *
 * 🔴 Takes the fields, not an object, so an unobserved turn allocates nothing:
 * the envelope is built only after we know someone is listening. A throwing
 * listener must never break a run, so each is called in its own try/catch.
 */
export const reportEngineProgress = (
    conversationId: string,
    kind: EngineProgressKind,
    fields?: Omit<EngineProgressEvent, 'kind' | 'conversationId'>,
): void => {
    const set = listeners.get(conversationId);
    // The fast path: no watcher ⇒ one Map lookup and out. No allocation.
    if (set === undefined || set.size === 0) return;
    const event: EngineProgressEvent = fields
        ? { ...fields, kind, conversationId }
        : { kind, conversationId };
    for (const listener of set) {
        try {
            listener(event);
        } catch {
            // A broken watcher is the watcher's problem — never the run's.
        }
    }
};

/** Convenience for the hottest two kinds, so the engine's loop stays one call. */
export const reportEngineToken = (conversationId: string, text: string): void => {
    if (!listeners.has(conversationId)) return;
    reportEngineProgress(conversationId, 'token', { text });
};

export const reportEngineThinking = (conversationId: string, text: string): void => {
    if (!listeners.has(conversationId)) return;
    reportEngineProgress(conversationId, 'thinking', { text });
};

/** How many conversations are being watched (diagnostics + tests). */
export const engineProgressWatchCount = (): number => listeners.size;

/** Test-only. */
export const __resetEngineProgressForTests = (): void => {
    listeners.clear();
};
