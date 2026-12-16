// Web-page fetching for the composer. When a user puts an http(s) URL in their
// message, we GET it and fold the page's readable text into that turn's context so
// the model can answer about it. The fetch runs through the desktop bridge's
// `exec_command` (curl) rather than the webview's fetch() — a WKWebView fetch to a
// third-party site is blocked by CORS, but a Rust-side curl is not.

import { detectPlatform, execCommand, hasDesktopBridge } from './desktop';

// Per-page character cap so a big page can't blow out the model's context window.
const MAX_CHARS = 12000;

// Pull http(s) URLs out of free text. "@"-mentions and file paths are left alone.
export function extractUrls(text: string): string[] {
    const matches = text.match(/\bhttps?:\/\/[^\s<>"']+/gi) ?? [];
    const urls: string[] = [];
    for (const raw of matches) {
        // Trailing punctuation usually belongs to the sentence, not the URL.
        const trimmed = raw.replace(/[.,;:!?)\]}>]+$/, '');
        try {
            const url = new URL(trimmed);
            if ((url.protocol === 'http:' || url.protocol === 'https:') && !urls.includes(url.href)) {
                urls.push(url.href);
            }
        } catch {
            // not a usable URL — ignore
        }
    }
    return urls;
}

export interface FetchedUrl {
    url: string;
    ok: boolean;
    text: string;
    error?: string;
}

// Compact host+path for the "read page" indicator (full URL goes in the tooltip).
export function shortUrl(url: string): string {
    try {
        const parsed = new URL(url);
        const path = parsed.pathname === '/' ? '' : parsed.pathname;
        const label = parsed.host + path + parsed.search;
        return label.length > 44 ? `${label.slice(0, 43)}…` : label;
    } catch {
        return url;
    }
}

// Quote a value for the platform shell. sh: single quotes make every other
// metacharacter literal. cmd.exe gives single quotes NO meaning (curl would
// receive them as part of the URL and reject the hostname), so use double
// quotes there and strip embedded double quotes — never legal in a URL anyway.
const shellQuote = (value: string): string =>
    detectPlatform() === 'windows'
        ? `"${value.replace(/"/g, '')}"`
        : `'${value.replace(/'/g, `'\\''`)}'`;

// Crude HTML → text: drop scripts/styles/head/comments, turn block-level closers
// into newlines, strip remaining tags, decode the few common entities, collapse
// whitespace. Good enough to give the model the page's visible prose.
function htmlToText(html: string): string {
    let text = html;
    text = text.replace(/<script[\s\S]*?<\/script>/gi, ' ');
    text = text.replace(/<style[\s\S]*?<\/style>/gi, ' ');
    text = text.replace(/<head[\s\S]*?<\/head>/gi, ' ');
    text = text.replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ');
    text = text.replace(/<!--[\s\S]*?-->/g, ' ');
    text = text.replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|footer|ul|ol|table|blockquote)>/gi, '\n');
    text = text.replace(/<br\s*\/?>/gi, '\n');
    text = text.replace(/<[^>]+>/g, ' ');
    text = text
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/&#x27;/gi, "'");
    text = text.replace(/[ \t\f\v]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n');
    return text.trim();
}

// Injectable seams so tests can drive the REAL curl path without the Tauri
// bridge (same convention as aipUpdateCheck's opts / agentHttp's transport).
// The defaults are the live desktop functions — omitting deps changes nothing.
export interface WebFetchDeps {
    execCommand?: (command: string, cwd?: string | null) => Promise<{
        stdout: string;
        stderr: string;
        exit_code: number;
    }>;
    hasDesktopBridge?: () => boolean;
}

// GET one URL and return its readable text (truncated). Never throws — failures
// come back as { ok: false, error } so a bad link doesn't abort the whole turn.
//
// 🔴 Deliberately UNCACHED. Every call runs a fresh curl with the FULL URL —
// query string included — shell-quoted into the command. There is no URL-keyed
// response cache, so a cache-busted URL (?cb=<ts>) always re-fetches and can
// never be served the stale body of the plain URL (web.test.ts locks this in).
export async function fetchUrl(url: string, deps: WebFetchDeps = {}): Promise<FetchedUrl> {
    const bridgeAvailable = deps.hasDesktopBridge ?? hasDesktopBridge;
    const run = deps.execCommand ?? execCommand;
    if (!bridgeAvailable()) {
        return { url, ok: false, text: '', error: 'Web fetching is only available in the desktop app.' };
    }
    try {
        // -sSL: quiet but show errors, follow redirects. Bounded by time + size.
        const command = `curl -sSL --max-time 20 --max-filesize 5000000 -A ${shellQuote('Mozilla/5.0 (ChatOSS)')} ${shellQuote(url)}`;
        const result = await run(command);
        if (result.exit_code !== 0) {
            return { url, ok: false, text: '', error: result.stderr.trim() || `curl exited ${result.exit_code}` };
        }
        const text = htmlToText(result.stdout).slice(0, MAX_CHARS);
        if (!text) return { url, ok: false, text: '', error: 'No readable text on the page.' };
        return { url, ok: true, text };
    } catch (error) {
        return { url, ok: false, text: '', error: (error as Error).message };
    }
}

export async function fetchUrls(urls: string[]): Promise<FetchedUrl[]> {
    // Wrapped (not `urls.map(fetchUrl)`) so the array index can't land in the
    // new `deps` parameter.
    return Promise.all(urls.map((url) => fetchUrl(url)));
}

// Fold fetched pages into one system preamble (empty when nothing was fetched).
export function buildUrlPreamble(fetched: FetchedUrl[]): string {
    if (fetched.length === 0) return '';
    const sections = fetched.map((page) =>
        page.ok
            ? `Contents fetched from ${page.url}:\n\n${page.text}`
            : `Could not fetch ${page.url}: ${page.error ?? 'unknown error'}`,
    );
    const intro =
        'The user included web link(s) in their message. Here is what was fetched from them — use it as reference material:';
    return [intro, ...sections].join('\n\n');
}
