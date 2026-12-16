// previewStore — the host-side registry for .aip app live previews.
//
// A .aip app with the `preview` capability calls window.chatoss.preview.launch
// (folderPath) to mount a SANDBOXED live preview of an app folder it picked —
// the same runtime a docked .aip uses, with the full bridge injected (real
// window.chatoss). The preview iframe is HOST-owned: it renders in a
// PreviewOverlay over the app's section (the app's own sandboxed frame cannot
// host another sandboxed frame with bridge injection — only the host can).
//
// This module is the module-level singleton (same pattern as approvals.ts /
// mcpRuntime.ts): the bridge registers/removes previews, and the host's
// PreviewOverlay component subscribes via useSyncExternalStore and renders the
// active one.

import { useSyncExternalStore } from 'react';

export interface PreviewRequest {
    /** Host-minted id (the bridge returns it to the app). */
    id: string;
    /** Absolute path to the app folder on disk (inside a picked root). */
    folderPath: string;
    /** The app's display name (from its manifest) for the titlebar. */
    name: string;
    /** Bumped by the bridge's reload() to force a re-read + re-launch. */
    reloadKey: number;
}

let active: PreviewRequest | null = null;
const listeners = new Set<() => void>();
let idCounter = 0;

const notify = (): void => {
    for (const listener of listeners) listener();
};

const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
};

const getSnapshot = (): PreviewRequest | null => active;

/** React hook: the active preview request (or null). */
export const useActivePreview = (): PreviewRequest | null =>
    useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

/** Register a preview (the bridge calls this after validating the folder).
 *  Replaces any existing preview — one preview at a time, like the Create
 *  app's preview pane. Returns the request. */
export const launchPreview = (folderPath: string, name: string): PreviewRequest => {
    idCounter += 1;
    active = { id: `preview-${idCounter}`, folderPath, name, reloadKey: 0 };
    notify();
    return active;
};

/** Bump a preview's reload key (re-read the folder + re-launch the frame). */
export const reloadPreview = (id: string): void => {
    if (active && active.id === id) {
        active = { ...active, reloadKey: active.reloadKey + 1 };
        notify();
    }
};

/** Remove the active preview (idempotent). */
export const closePreview = (id: string): void => {
    if (active && active.id === id) {
        active = null;
        notify();
    }
};
