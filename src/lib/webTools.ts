// Web search/fetch tools, offered in all three chat sections when the user is
// signed in to Ollama AND the composer's globe toggle is on. Both execute
// against the local daemon's experimental endpoints (see lib/ollama.ts), which
// forward with the signed-in account's credentials — no API key in the app.

import { webFetch, webSearch, type ToolCall, type ToolDefinition } from './ollama';

export const WEB_SEARCH_NAME = 'web_search';
export const WEB_FETCH_NAME = 'web_fetch';

export const webToolDefinitions: ToolDefinition[] = [
    {
        type: 'function',
        function: {
            name: WEB_SEARCH_NAME,
            description:
                'Search the live web and get back the top results (title, URL, and page content). Use this for anything that needs current or factual information from the internet.',
            parameters: {
                type: 'object',
                properties: {
                    query: { type: 'string', description: 'The search query.' },
                },
                required: ['query'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: WEB_FETCH_NAME,
            description: 'Fetch one web page by URL and get back its readable text content.',
            parameters: {
                type: 'object',
                properties: {
                    url: { type: 'string', description: 'The full URL to fetch (https://…).' },
                },
                required: ['url'],
            },
        },
    },
];

export const WEB_TOOL_NAMES = new Set(webToolDefinitions.map((def) => def.function.name));

export const WEB_SEARCH_HINT =
    'Web access is ON. Use web_search for anything that may have changed since your training (news, prices, releases, docs, weather) and web_fetch to read a specific page. Base such answers on the results and mention the source URLs.';

// Background web search for PAYING users: the tool is always available but the
// model should only reach for it when it genuinely needs current/factual info
// it doesn't already know. Keeps token + usage cost down — the AI shouldn't
// search for things it can answer from its own knowledge.
export const WEB_SEARCH_HINT_BACKGROUND =
    'Web search and web fetch tools are available in the background. Only use them when you genuinely need current or factual information you do not already know (recent news, prices, releases, docs, URLs the user shared). Do not search for things you can answer from your own knowledge. When you do search, base your answer on the results and mention the source URLs.';

// ── Availability mirror (for non-React modules like the app bridge) ─────────
// Whether web search can actually run right now depends on React-held account
// state (a signed-in Ollama account for the local daemon path, or a paid
// ChatOSS plan for the server-side path). The built-in engines read that state
// directly; the .aip app bridge (lib/appBridge.ts) is a plain module, so App.tsx
// keeps this module-level mirror in sync — the same pattern as
// setCloudModelGate in lib/cloud.ts. Defaults to false until the first
// Ollama-user / cloud-status resolution.
let webSearchAvailableMirror = false;
export const setWebSearchAvailable = (available: boolean): void => {
    webSearchAvailableMirror = available;
};
export const isWebSearchAvailable = (): boolean => webSearchAvailableMirror;

// Bound tool-result size so a few searches can't blow out a small local
// context window. Search results are clipped per result; fetches per page.
const SEARCH_RESULT_CHARS = 2000;
const FETCH_RESULT_CHARS = 8000;
const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max)}…`);

export interface WebToolOutcome {
    // Fed back to the model as the tool turn.
    result: string;
    // Short human-readable line for the transcript's "⚙ tool — note" annotation.
    note: string;
}

export async function executeWebTool(call: ToolCall, signal?: AbortSignal): Promise<WebToolOutcome> {
    const name = call.function?.name ?? '';
    const args = (call.function?.arguments ?? {}) as Record<string, unknown>;
    try {
        if (name === WEB_SEARCH_NAME) {
            const query = String(args.query ?? '').trim();
            if (!query) return { result: 'Error: web_search needs a "query" argument.', note: 'missing query' };
            const results = await webSearch(query, 5, signal);
            if (results.length === 0) {
                return { result: `No results for "${query}".`, note: `searched “${query}” — no results` };
            }
            const body = results
                .map(
                    (entry, index) =>
                        `[${index + 1}] ${entry.title ?? '(untitled)'}\n${entry.url ?? ''}\n${clip(entry.content ?? '', SEARCH_RESULT_CHARS)}`,
                )
                .join('\n\n');
            return {
                result: body,
                note: `searched “${query}” · ${results.length} result${results.length === 1 ? '' : 's'}`,
            };
        }
        if (name === WEB_FETCH_NAME) {
            const url = String(args.url ?? '').trim();
            if (!url) return { result: 'Error: web_fetch needs a "url" argument.', note: 'missing url' };
            const page = await webFetch(url, signal);
            const content = clip(page.content ?? '', FETCH_RESULT_CHARS) || '(the page had no readable text)';
            return {
                result: `${page.title ? `# ${page.title}\n\n` : ''}${content}`,
                note: `read ${url}`,
            };
        }
        return { result: `Error: unknown web tool "${name}".`, note: 'unknown tool' };
    } catch (err) {
        // A user Stop aborts the fetch — let it escape so the turn actually stops.
        if ((err as Error).name === 'AbortError') throw err;
        const message = (err as Error).message || 'request failed';
        return { result: `Error: ${message}`, note: message };
    }
}
