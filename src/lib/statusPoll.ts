// A tiny, dependency-free "poll until a condition holds or we time out" loop.
//
// This is extracted from cloud.ts on purpose: cloud.ts pulls in the Tauri
// bridge and reads Vite `import.meta.env` at module load, so it can't be
// imported by a plain `npx tsx` unit test. Keeping the loop's control flow
// here — with injectable `delay`/`now`/`isCancelled` — lets us test the timing
// and stop-conditions in isolation (see statusPoll.test.ts), the same
// mock-the-dependencies approach the Kanban tool executor is tested with.
//
// cloud.ts wraps this with getAccountStatus to build pollAccountStatusUntilPaid,
// which the desktop uses to reflect a just-purchased plan within seconds instead
// of waiting for the 5-minute status interval.

export type PollOutcome =
    | 'done' // isDone(value) returned true
    | 'timeout' // deadline passed before isDone
    | 'stop' // fetch() returned null (caller signalled "give up", e.g. signed out)
    | 'cancelled'; // isCancelled() returned true

export interface PollUntilOptions<T> {
    // Fetch one sample. Return the value to evaluate; `null` to STOP the loop
    // immediately (outcome 'stop') — e.g. the session expired mid-poll; or
    // `undefined` to SKIP this round (a transient failure we should ignore and
    // retry, not treat as a definite result — keeps the deadline running).
    fetch: () => Promise<T | null | undefined>;
    // True once `value` satisfies the target condition; the loop stops ('done').
    isDone: (value: T) => boolean;
    // Called with every non-null sample (including non-final ones) so a caller
    // can update the UI as soon as each snapshot arrives, not just at the end.
    onValue?: (value: T) => void;
    // Delay between polls (ms) and the overall wall-clock budget (ms).
    intervalMs: number;
    timeoutMs: number;
    // Cooperative cancellation, checked at the top of each iteration.
    isCancelled?: () => boolean;
    // Injectable for tests; default to real timers / clock.
    delay?: (ms: number) => Promise<void>;
    now?: () => number;
}

// Poll `fetch` every `intervalMs` until `isDone` holds, `fetch` returns null,
// the caller cancels, or `timeoutMs` elapses. The first sample is taken
// immediately (no leading delay). The deadline is checked AFTER each sample, so
// a value that satisfies `isDone` right at the deadline still wins ('done').
export async function pollUntil<T>(opts: PollUntilOptions<T>): Promise<PollOutcome> {
    const delay = opts.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const now = opts.now ?? (() => Date.now());
    const isCancelled = opts.isCancelled ?? (() => false);
    const deadline = now() + opts.timeoutMs;

    for (;;) {
        if (isCancelled()) return 'cancelled';
        const value = await opts.fetch();
        if (value === null) return 'stop';
        // `undefined` = transient/no-op sample: don't report or evaluate it, just
        // wait and retry (still bounded by the deadline) so a network blip doesn't
        // end the poll as if we'd gotten a definite answer.
        if (value !== undefined) {
            opts.onValue?.(value);
            if (opts.isDone(value)) return 'done';
        }
        if (now() >= deadline) return 'timeout';
        await delay(opts.intervalMs);
    }
}
