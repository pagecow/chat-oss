// Compact context-window label, shared by the model picker (ModelSelector) AND
// the Models app (ModelsSection) so the two never drift — they did: the Models
// app was K-only and rendered a 1M-context model as "1024K".
//
// K is 1024-based (so 262,144 → "256K", matching how context windows are sized);
// M and B are shown to one decimal and drop a trailing ".0" ("1M", "1.4M", "2B").
// Both 1,000,000 and 1,048,576 render as "1M".
export const formatContextLength = (tokens?: number | null): string => {
    if (!tokens || tokens <= 0) return '';
    if (tokens >= 1_000_000_000) {
        const b = Math.round((tokens / 1_073_741_824) * 10) / 10;
        return `${Number.isInteger(b) ? b : b.toFixed(1)}B`;
    }
    if (tokens >= 1_000_000) {
        const m = Math.round((tokens / 1_048_576) * 10) / 10;
        return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
    }
    if (tokens >= 1024) {
        const k = tokens / 1024;
        return `${Number.isInteger(k) ? k : Math.round(k)}K`;
    }
    return String(tokens);
};
