import { useCallback, useEffect, useRef, useState } from 'react';

// ─────────────────────────────────────────────────────────────────────────────
// Persisted composer draft
// ─────────────────────────────────────────────────────────────────────────────
// A composer's input text is normally local React state (`useState('')`), which
// is destroyed the instant its section unmounts — e.g. when the user switches
// from Kanban to Chat and back, anything they typed into the Kanban composer
// vanishes because `KanbanChatPane` unmounted. This hook keeps the draft in a
// module-level Map (outside React's tree) keyed by a stable id (section +
// conversation), so the text survives unmount/remount and even a conversation
// switch: each conversation remembers its own unsent draft.
//
// Usage:
//   const [input, setInput] = usePersistedDraft(`kanban:${convId ?? 'none'}`);
//
// The returned setter mirrors useState's setter (accepts a string or an updater
// function) so it is a drop-in replacement for `useState('')` in a composer.
// ─────────────────────────────────────────────────────────────────────────────

const drafts = new Map<string, string>();

/**
 * Return the persisted draft for `key`, updating the store whenever it changes.
 * A `useState`-like API that survives unmount/remount because the value lives in
 * a module-level Map rather than component state.
 */
export function usePersistedDraft(key: string): [string, (value: string | ((prev: string) => string)) => void] {
    const [state, setState] = useState<string>(() => drafts.get(key) ?? '');
    // Keep React state in sync when the key changes (e.g. switching conversations).
    const keyRef = useRef(key);
    keyRef.current = key;
    useEffect(() => {
        setState(drafts.get(key) ?? '');
    }, [key]);

    const setValue = useCallback((value: string | ((prev: string) => string)) => {
        setState((prev) => {
            const next = typeof value === 'function' ? (value as (prev: string) => string)(prev) : value;
            drafts.set(keyRef.current, next);
            return next;
        });
    }, []);

    return [state, setValue];
}

/** Clear the persisted draft for a key (e.g. after a successful send). */
export function clearPersistedDraft(key: string): void {
    drafts.delete(key);
}

/** Read the persisted draft for a key without subscribing to it. */
export function readPersistedDraft(key: string): string {
    return drafts.get(key) ?? '';
}