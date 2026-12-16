// ── Cloud proxy error handling ───────────────────────────────────────────────
//
// The web app's /api/chat and /api/embeddings reject with structured JSON
// bodies: guard rejections (401/402/403/429) carry string `error`/`message`
// fields and `upgrade: true` when the problem really is the user's plan;
// normalized upstream (OpenRouter) failures carry `upgrade: false` and a
// human-readable string `message` (see the web repo's "Proxy error contract").
//
// Kept dependency-free (no Vite/Tauri imports) so it is unit-testable with
// `npx tsx src/lib/cloudErrors.test.ts`, like statusPoll.ts / cloudStreamReducer.ts.

export interface CloudProxyErrorInfo {
    status: number;
    message: string;
    upgrade: boolean;
    spent?: number;
    cap?: number;
}

// Pull a human-readable string out of an error body without ever rendering a
// non-string. Raw OpenRouter rejections are { error: { message, code } } —
// an OBJECT-valued `error`, which template-stringifies to "[object Object]".
// The proxy normalizes those since 2026-07-17, but anything that reaches us
// unnormalized (older server, other upstreams) must still degrade readably.
export const extractCloudErrorMessage = (body: unknown): string => {
    if (typeof body !== 'object' || body === null) return '';
    const { message, error } = body as { message?: unknown; error?: unknown };
    if (typeof message === 'string' && message) return message;
    if (typeof error === 'string' && error) return error;
    if (typeof error === 'object' && error !== null) {
        const nested = (error as { message?: unknown }).message;
        if (typeof nested === 'string' && nested) return nested;
    }
    return '';
};

// Parse a 401/402/403/429 proxy rejection into a user-facing error. Returns
// null when the status isn't a known rejection (caller surfaces the raw text).
export const parseCloudProxyError = async (response: Response): Promise<CloudProxyErrorInfo | null> => {
    const status = response.status;
    if (status !== 401 && status !== 402 && status !== 403 && status !== 429) return null;
    let body: { upgrade?: unknown; spent?: unknown; cap?: unknown } = {};
    try {
        body = (await response.json()) as typeof body;
    } catch {
        // Non-JSON body — synthesize a minimal error from the status.
    }
    const message =
        extractCloudErrorMessage(body) ||
        (status === 401
            ? 'Your session has expired. Sign in again to continue using cloud models.'
            : status === 402
              ? 'Cloud models require a ChatOSS subscription. Upgrade to Starter, Plus, Pro, or Ultra.'
              : status === 403
                ? 'This model isn’t included in your plan. Upgrade to unlock more models.'
                : status === 429
                  ? 'You’ve reached your monthly cloud usage cap. Upgrade for more usage.'
                  : 'Cloud request failed.');
    return {
        status,
        message,
        // Only nudge toward an upgrade when the server SAYS it's a plan
        // problem. The guard sends upgrade: true on every real plan/usage
        // rejection; a transient upstream 429 (provider rate-limit) must not
        // be dressed up as "buy a bigger plan".
        upgrade: body.upgrade === true,
        spent: typeof body.spent === 'number' ? body.spent : undefined,
        cap: typeof body.cap === 'number' ? body.cap : undefined,
    };
};

// Build a user-facing markdown string for a cloud proxy error, with an upgrade
// nudge. Used by all three chat engines' catch blocks.
export const cloudProxyErrorMarkdown = (error: CloudProxyErrorInfo): string => {
    let text = `_${error.message}_`;
    if (error.upgrade) {
        text += `\n\n_[Upgrade your plan](https://chatoss.ai/account) to use cloud models, or switch to a local Ollama model (free, no limit)._`;
    }
    return text;
};

// Thrown when the cloud proxy rejects so the chat engine can surface the
// message (and, for real plan problems, the upgrade prompt) instead of a
// generic "connection failed" message.
export class CloudProxyError extends Error {
    status: number;
    upgrade: boolean;
    spent?: number;
    cap?: number;
    constructor(info: { status: number; message: string; upgrade: boolean; spent?: number; cap?: number }) {
        super(info.message);
        this.name = 'CloudProxyError';
        this.status = info.status;
        this.upgrade = info.upgrade;
        this.spent = info.spent;
        this.cap = info.cap;
    }
}
