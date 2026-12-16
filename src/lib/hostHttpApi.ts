// hostHttpApi — the host half of window.chatoss.http.
//
// A "hostHttp" app makes HTTP requests with NO CORS (impossible from its sandboxed
// iframe). The security boundary is the manifest's httpAllowlist enforced IN RUST
// (`http_request`): the request host must be on the allowlist AND resolve to a
// public IP — an SSRF guard blocks loopback / private / link-local / cloud-metadata
// addresses even if a listed domain resolves to one, and redirects are NOT followed.
// The allowlist ALWAYS comes from the manifest (passed by the bridge), never from
// app args, so app code cannot widen its own reach. The user can also switch the
// whole capability off in the app's Permissions modal.

import { invoke } from '@tauri-apps/api/core';
import { hasDesktopBridge } from './desktop';

export interface HttpRequestOptions {
    url: string;
    /** GET (default), POST, PUT, PATCH, DELETE, HEAD, … */
    method?: string;
    headers?: Record<string, string>;
    /** Request body (string). Encode JSON yourself and set Content-Type. */
    body?: string;
}

export interface HttpResponse {
    status: number;
    headers: Record<string, string>;
    body: string;
}

/**
 * Make an HTTP request on behalf of an app, restricted to `allow` (its manifest
 * httpAllowlist) + the Rust SSRF guard. Rejects off-desktop, on an empty/invalid
 * URL, on a non-allowlisted host, or when the host resolves only to an internal
 * address. Does not follow redirects — a 3xx is returned as-is.
 */
export const hostHttpRequest = async (opts: HttpRequestOptions, allow: string[]): Promise<HttpResponse> => {
    if (!hasDesktopBridge()) {
        throw new Error('Host HTTP needs the ChatOSS desktop app.');
    }
    const url = String(opts?.url ?? '').trim();
    if (!url) {
        throw new Error('http.request needs a url.');
    }
    return invoke<HttpResponse>('http_request', {
        req: {
            url,
            method: opts?.method ? String(opts.method) : null,
            headers: opts?.headers ?? null,
            body: opts?.body != null ? String(opts.body) : null,
            allow,
        },
    });
};
