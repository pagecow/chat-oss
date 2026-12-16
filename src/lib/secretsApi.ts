// secretsApi — the host half of window.chatoss.secrets.
//
// OS-keychain-backed secrets for .aip apps: server keys and tokens (Connect's
// Server Keys section, Stripe keys, …) stored in the macOS Keychain / Windows
// Credential Manager / Linux Secret Service — never in localStorage or SQLite.
// Per-app namespaced: the appId comes from the HOST (the bridge), never from
// app args, so an app can only ever touch its OWN secrets. Values never cross
// SQLite; only the name list is persisted (names aren't secret).

import { invoke } from '@tauri-apps/api/core';

/** Store a secret under a name (per-app namespaced). Overwrites an existing
 *  value under the same name. */
export const secretsSet = (appId: string, name: string, value: string): Promise<void> =>
    invoke('secrets_set', { appId, name, value });

/** Read a secret back. Rejects when nothing is stored under the name. */
export const secretsGet = (appId: string, name: string): Promise<string> =>
    invoke('secrets_get', { appId, name });

/** Delete a secret (idempotent). */
export const secretsDelete = (appId: string, name: string): Promise<void> =>
    invoke('secrets_delete', { appId, name });

/** List the names this app has stored (names only — never values). */
export const secretsList = (appId: string): Promise<string[]> =>
    invoke('secrets_list', { appId });
