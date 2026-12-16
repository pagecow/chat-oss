// openExternalApi — the host half of window.chatoss.openExternal.
//
// An "openExternal" app hands a URL to the user's default browser / mail client.
// The security boundary is enforced IN RUST (`open_external`): the scheme must be
// http/https/mailto (never file:// or a bare local path that could launch an
// executable), and for http/https the host must be on the manifest
// `openExternalAllowlist`. The allowlist ALWAYS comes from the manifest (passed by
// the bridge), never from app args. mailto: links always work (they open the mail
// composer). The user can also switch the whole capability off in the Permissions
// modal.

import { invoke } from '@tauri-apps/api/core';
import { hasDesktopBridge } from './desktop';

/**
 * Open a URL in the user's default app. `allow` is the app's manifest
 * openExternalAllowlist (http/https hosts). Rejects off-desktop, on an empty URL,
 * on a disallowed scheme (only http/https/mailto), or an off-allowlist host.
 */
export const openExternalUrl = async (url: string, allow: string[]): Promise<void> => {
    if (!hasDesktopBridge()) {
        throw new Error('Opening external links needs the ChatOSS desktop app.');
    }
    const u = String(url ?? '').trim();
    if (!u) {
        throw new Error('openExternal.open needs a url.');
    }
    await invoke('open_external', { url: u, allow });
};
