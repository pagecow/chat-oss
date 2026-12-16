// Recently-used model tracking for the picker's "Recent" sort. A model counts
// as used when the user selects it in any picker AND when a turn actually runs
// with it (all three engines call noteModelUsed at turn start) — so the order
// reflects real use, not just clicks. Most recent first, deduped, capped.

const KEY = 'chatoss.modelRecents.v1';
const MAX_RECENTS = 40;

export const loadModelRecents = (): string[] => {
    try {
        const stored = localStorage.getItem(KEY);
        const parsed = stored ? (JSON.parse(stored) as unknown) : [];
        return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === 'string') : [];
    } catch {
        return [];
    }
};

export const noteModelUsed = (name: string): void => {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    try {
        const next = [trimmed, ...loadModelRecents().filter((entry) => entry !== trimmed)].slice(0, MAX_RECENTS);
        localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
        // quota/serialization failure — recents are a nicety, never break a turn
    }
};
