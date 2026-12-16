// Actions for Kanban card attachments that touch the OS: download a file to the
// user's Downloads folder, and open a file in the OS default app. Both work from a
// stored Attachment's dataUrl (base64) so no separate payload is needed.
//
// Download:
//   • Desktop (Tauri) — ask the OS for the Downloads dir (@tauri-apps/api/path
//     `downloadDir`), write the decoded bytes there with the fs plugin's
//     `writeFile`, then reveal it in Finder/Explorer (best-effort). Falls back to a
//     native save dialog if the Downloads path can't be resolved.
//   • Browser — synthesize a Blob + <a download> click (the Vite dev fallback).
//
// Open in default app:
//   • Desktop — write the bytes to a temp file (app cache / temp dir) and hand the
//     path to @tauri-apps/plugin-shell `open`, which routes to the OS default app.
//   • Browser — no equivalent; falls back to downloading (the <a download> path).
//
// The dataUrl is the source of truth for bytes. Name-only placeholders (empty
// dataUrl, e.g. legacy large-file entries) can't be downloaded/opened — callers
// should guard with hasData(att) before offering the actions.

import type { Attachment } from '../lib/images';
import { hasDesktopBridge } from '../lib/desktop';

/** True when the attachment actually carries bytes (not a name-only placeholder). */
export const attachmentHasData = (att: Attachment): boolean => Boolean(att.dataUrl);

// Decode a data URL ("data:<mime>;base64,<...>") into { bytes, mime }. Returns null
// for an empty/non-data-url value.
const decodeDataUrl = (dataUrl: string): { bytes: Uint8Array; mime: string } | null => {
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return null;
    const meta = dataUrl.slice(0, comma); // "data:<mime>;base64"
    const base64 = dataUrl.slice(comma + 1);
    const mimeMatch = /data:([^;]+)/.exec(meta);
    const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
    try {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        return { bytes, mime };
    } catch {
        return null;
    }
};

// Browser-only fallback: trigger a download via a synthetic <a download> click.
const browserDownload = (att: Attachment) => {
    const decoded = decodeDataUrl(att.dataUrl);
    const blob = decoded
        ? new Blob([decoded.bytes], { type: decoded.mime })
        : new Blob([att.name], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = att.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
};

/**
 * Save an attachment's bytes to the user's Downloads folder (desktop) or trigger a
 * browser download (Vite dev / non-Tauri context). Resolves to true on success.
 */
export const downloadAttachment = async (att: Attachment): Promise<boolean> => {
    if (!attachmentHasData(att)) return false;

    // Browser fallback.
    if (!hasDesktopBridge()) {
        browserDownload(att);
        return true;
    }

    try {
        const [{ downloadDir, join }, { writeFile }] = await Promise.all([
            import('@tauri-apps/api/path'),
            import('@tauri-apps/plugin-fs'),
        ]);
        const decoded = decodeDataUrl(att.dataUrl);
        if (!decoded) return false;

        const dir = await downloadDir();
        const dest = await join(dir, att.name);
        await writeFile(dest, decoded.bytes);
        return true;
    } catch {
        // If the Downloads path or fs write fails for any reason, fall back to a
        // native save dialog so the user still gets the file.
        try {
            const { save } = await import('@tauri-apps/plugin-dialog');
            const decoded = decodeDataUrl(att.dataUrl);
            if (!decoded) return false;
            const path = await save({ defaultPath: att.name });
            if (!path) return false;
            const { writeFile } = await import('@tauri-apps/plugin-fs');
            await writeFile(path, decoded.bytes);
            return true;
        } catch {
            return false;
        }
    }
};

/**
 * Open an attachment in the OS default app. Desktop writes the bytes to a temp file
 * (in the app's temp/cache dir) and hands the path to the shell `open` plugin. In
 * the browser there is no equivalent, so it falls back to downloading.
 */
export const openAttachment = async (att: Attachment): Promise<boolean> => {
    if (!attachmentHasData(att)) return false;

    // Browser fallback — just download it.
    if (!hasDesktopBridge()) {
        browserDownload(att);
        return true;
    }

    try {
        const [{ tempDir, join }, { writeFile }, { open }] = await Promise.all([
            import('@tauri-apps/api/path'),
            import('@tauri-apps/plugin-fs'),
            import('@tauri-apps/plugin-shell'),
        ]);
        const decoded = decodeDataUrl(att.dataUrl);
        if (!decoded) return false;

        // Write to a unique-ish temp path so repeated opens don't collide.
        const dir = await tempDir();
        const safeName = `chatoss-attach-${Date.now()}-${att.name}`;
        const dest = await join(dir, safeName);
        await writeFile(dest, decoded.bytes);
        await open(dest);
        return true;
    } catch {
        // If temp-write/open fails, fall back to a download so the user isn't stuck.
        return downloadAttachment(att);
    }
};