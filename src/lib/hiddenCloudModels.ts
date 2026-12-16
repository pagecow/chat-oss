// Cloud models the user removed from the picker. Ollama's recommendations
// catalog keeps advertising models even after /api/delete on a manifest stub,
// so we filter those names out of the merged list until the user pulls again.

const KEY = 'chatoss.hiddenCloudModels.v1';

export const loadHiddenCloudModels = (): Set<string> => {
    try {
        const stored = localStorage.getItem(KEY);
        const parsed = stored ? (JSON.parse(stored) as unknown) : [];
        return new Set(Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === 'string') : []);
    } catch {
        return new Set();
    }
};

export const hideCloudModel = (name: string): void => {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    try {
        const next = new Set(loadHiddenCloudModels());
        next.add(trimmed);
        localStorage.setItem(KEY, JSON.stringify([...next]));
    } catch {
        // picker nicety — never break delete
    }
};

export const unhideCloudModel = (name: string): void => {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    try {
        const next = loadHiddenCloudModels();
        if (!next.delete(trimmed)) return;
        localStorage.setItem(KEY, JSON.stringify([...next]));
    } catch {
        // ignore
    }
};
