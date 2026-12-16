// Quit-time run cancellation (RC-4).
//
// The quit handshake (App.tsx → app-will-quit → flushDbWrites → ack) must not
// let an in-flight agent run keep streaming while the app tears down — and the
// run's persisted status must be honest. Stores that own runs (the Auto
// scheduler, the background-task scheduler) register a handler here; App.tsx
// runs them BEFORE flushing, so a run is cancelled and marked interrupted
// first, and that final status is what reaches SQLite.

type QuitHandler = () => void | Promise<void>;

const handlers = new Set<QuitHandler>();

/** Register a before-quit handler. Returns an unregister function. */
export const registerQuitHandler = (handler: QuitHandler): (() => void) => {
    handlers.add(handler);
    return () => handlers.delete(handler);
};

/** Run every registered handler (never throws — one bad handler must not
 *  block the quit flush). */
export const runQuitHandlers = async (): Promise<void> => {
    for (const handler of [...handlers]) {
        try {
            await handler();
        } catch (err) {
            console.error('[chatoss] quit handler failed:', err);
        }
    }
};
