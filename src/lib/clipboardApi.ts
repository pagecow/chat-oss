// clipboardApi — the host half of window.chatoss.clipboard.
//
// Read and write are SEPARATE capabilities (clipboardRead / clipboardWrite) so an
// app can copy text out without also gaining read of whatever the user last
// copied. Per the revised owner consent policy (2026-07-22), clipboard is a
// low-friction convenience: it does NOT show an install warning and does NOT
// prompt on first use — only genuine machine/data-access risks (terminal, files,
// notifications) interrupt the user. The user can still turn either half off any
// time in the app's per-app Permissions modal; that toggle is enforced UPSTREAM in
// appBridge (a declared-but-disabled capability is refused before these helpers
// run), so these are thin wrappers over the Rust clipboard commands.

import { invoke } from '@tauri-apps/api/core';
import { hasDesktopBridge } from './desktop';

/**
 * Write text to the system clipboard. Resolves true when written; rejects
 * off-desktop. The clipboardWrite capability + the user's per-app toggle are
 * enforced upstream in appBridge, so reaching here means it's allowed.
 */
export const writeClipboardText = async (text: string): Promise<boolean> => {
    if (!hasDesktopBridge()) {
        throw new Error('Clipboard access needs the ChatOSS desktop app.');
    }
    await invoke('clipboard_write_text', { text: String(text ?? '') });
    return true;
};

/**
 * Read the system clipboard's text. Resolves the current text; rejects
 * off-desktop. The clipboardRead capability + the user's per-app toggle are
 * enforced upstream in appBridge.
 */
export const readClipboardText = async (): Promise<string> => {
    if (!hasDesktopBridge()) {
        throw new Error('Clipboard access needs the ChatOSS desktop app.');
    }
    const text = await invoke<string>('clipboard_read_text');
    return typeof text === 'string' ? text : '';
};
