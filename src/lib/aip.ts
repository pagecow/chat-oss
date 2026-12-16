// .aip — "AI Program", the portable app format for ChatOSS.
//
// A .aip IS a zip archive of an app folder (the way .ipa/.apk are zips):
//
//   my-app.aip
//   ├── app.json      ← manifest (required — see lib/appManifest.ts)
//   ├── index.html    ← entry point (required)
//   ├── main.js       ← any vanilla JS/CSS/assets, any folder structure
//   ├── style.css
//   └── icon.png      ← optional app icon (named by manifest "icon")
//
// This module owns the FORMAT only: parsing bytes into a validated app
// (manifest + files + icon) and building bytes back from files. The installed-
// app store lives in lib/externalApps.ts; the sandbox runtime that executes an
// app lives in lib/appRuntime.ts. Built-in apps never travel as .aip files —
// they ship inside ChatOSS itself (see lib/appRegistry.ts).

import { unzipSync, zipSync } from 'fflate';
import type { AppManifest } from './appManifest';
import { normalizeManifest, validateManifest } from './appManifest';
import { APP_DESCRIPTORS } from './appRegistry';

/** Total uncompressed size cap — .aip apps persist in SQLite, keep them small. */
const MAX_UNPACKED_BYTES = 20 * 1024 * 1024; // 20 MB

// ── Base64 helpers (chunked — WKWebView-safe for large files) ────────────────

export const bytesToBase64 = (bytes: Uint8Array): string => {
    let binary = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
        binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
    }
    return btoa(binary);
};

export const base64ToBytes = (b64: string): Uint8Array => {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
};

// ── File-type helpers ────────────────────────────────────────────────────────

const IMAGE_MIME: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    ico: 'image/x-icon',
};

const extensionOf = (path: string): string => path.split('.').pop()?.toLowerCase() ?? '';

export const isImagePath = (path: string): boolean => extensionOf(path) in IMAGE_MIME;

/** Text assets get inlined into the sandbox as-is; everything else — including
 *  SVG, which apps reference via <img src> — becomes a data URL. */
export const isTextPath = (path: string): boolean =>
    ['html', 'htm', 'js', 'mjs', 'css', 'json', 'txt', 'md'].includes(extensionOf(path));

export const dataUrlFor = (path: string, bytes: Uint8Array): string => {
    const mime = IMAGE_MIME[extensionOf(path)] ?? 'application/octet-stream';
    return `data:${mime};base64,${bytesToBase64(bytes)}`;
};

// ── Parsing (.aip bytes → validated app) ─────────────────────────────────────

export interface ParsedAip {
    manifest: AppManifest;
    /** Every file in the archive (junk stripped), path → raw bytes. */
    files: Record<string, Uint8Array>;
    /** The manifest's icon file as a data URL, if present and an image. */
    iconDataUrl?: string;
    /** Total uncompressed size, for the install summary. */
    totalBytes: number;
}

const isJunkPath = (path: string): boolean =>
    path.endsWith('/') || // directory entries
    path.startsWith('__MACOSX/') ||
    path.split('/').some((seg) => seg === '.DS_Store' || seg.startsWith('._'));

/** People zip either the folder's CONTENTS or the folder ITSELF — accept both
 *  by stripping a single shared root directory when every file sits under it. */
const stripSharedRoot = (paths: string[]): ((path: string) => string) => {
    if (paths.length === 0) return (p) => p;
    const firstSlash = paths[0].indexOf('/');
    if (firstSlash <= 0) return (p) => p;
    const root = paths[0].slice(0, firstSlash + 1);
    const allShareRoot = paths.every((p) => p.startsWith(root));
    return allShareRoot ? (p) => p.slice(root.length) : (p) => p;
};

const RESERVED_ID_PREFIX = 'com.chatoss.';

/**
 * Parse and validate .aip bytes. Throws readable, user-facing errors.
 * The returned manifest is normalized (defaults filled) and forced external
 * (builtIn is never honored from an installed file).
 */
export const parseAipBytes = (bytes: Uint8Array): ParsedAip => {
    let unzipped: Record<string, Uint8Array>;
    try {
        unzipped = unzipSync(bytes);
    } catch {
        throw new Error('That file is not a .aip — it could not be read as a zip archive.');
    }

    const rawPaths = Object.keys(unzipped).filter((p) => !isJunkPath(p));
    if (rawPaths.length === 0) throw new Error('That archive is empty.');
    const normalize = stripSharedRoot(rawPaths);

    const files: Record<string, Uint8Array> = {};
    let totalBytes = 0;
    for (const rawPath of rawPaths) {
        const path = normalize(rawPath);
        if (!path) continue;
        files[path] = unzipped[rawPath];
        totalBytes += unzipped[rawPath].length;
    }
    if (totalBytes > MAX_UNPACKED_BYTES) {
        throw new Error(
            `This app unpacks to ${(totalBytes / 1024 / 1024).toFixed(1)} MB — the limit is ${MAX_UNPACKED_BYTES / 1024 / 1024} MB. Trim large assets.`,
        );
    }

    const manifestBytes = files['app.json'];
    if (!manifestBytes) {
        throw new Error('No app.json found at the root of the archive. Every .aip needs an app.json manifest.');
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(new TextDecoder().decode(manifestBytes));
    } catch {
        throw new Error('app.json is not valid JSON.');
    }
    const result = validateManifest(parsed);
    if (!result.valid) {
        throw new Error(`app.json has problems:\n${result.errors.map((e) => `• ${e}`).join('\n')}`);
    }
    // Installed apps are ALWAYS external — builtIn can't be claimed from a file.
    const manifest = normalizeManifest({ ...(parsed as AppManifest), builtIn: false });

    if (manifest.id.startsWith(RESERVED_ID_PREFIX) || APP_DESCRIPTORS.some((d) => d.module === manifest.id)) {
        throw new Error(`The app id "${manifest.id}" is reserved for built-in ChatOSS apps. Pick your own, e.g. "com.yourname.${manifest.id.split('.').pop() ?? 'app'}".`);
    }
    // The id becomes a URL host (aip://<id>/…) — hosts are lowercase and a
    // restricted character set. Enforce at install so it can't break later.
    if (!/^[a-z0-9][a-z0-9.-]*$/.test(manifest.id)) {
        throw new Error(
            `The app id "${manifest.id}" must be lowercase letters, digits, dots, and dashes (it becomes a URL, e.g. "com.you.myapp").`,
        );
    }
    if (!files[manifest.entry]) {
        throw new Error(`The entry file "${manifest.entry}" is missing from the archive.`);
    }

    let iconDataUrl: string | undefined;
    if (manifest.icon) {
        const iconBytes = files[manifest.icon];
        if (!iconBytes) {
            throw new Error(`The manifest names an icon "${manifest.icon}", but that file is not in the archive.`);
        }
        if (!isImagePath(manifest.icon)) {
            throw new Error(`The icon "${manifest.icon}" must be a PNG, JPEG, WebP, GIF, or SVG image.`);
        }
        iconDataUrl = dataUrlFor(manifest.icon, iconBytes);
    }

    return { manifest, files, iconDataUrl, totalBytes };
};

/** Build .aip bytes (a zip archive) from an app's files. */
export const buildAipBytes = (files: Record<string, Uint8Array>): Uint8Array =>
    zipSync(files, { level: 6 });

/** Suggested file name for an app's .aip (e.g. "notepad.aip"). */
export const aipFileName = (manifest: AppManifest): string =>
    `${manifest.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'app'}.aip`;
