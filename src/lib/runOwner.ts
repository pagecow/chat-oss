// Which page of which window owns a run — the identity half of surviving a web-view
// restart. The rules that USE it live in code/turn/reloadRecovery.ts (`isOwnerDead`);
// this module only answers "who am I?" and "which windows exist right now?".
//
// WHY A PAGE EPOCH. A window label is stable across a reload, so "this window" cannot
// by itself tell a run this page started from one its dead predecessor started. A
// per-page-load id can: it is minted when the module loads, so a reload — a web view the
// OS killed, a dev full-reload, an app relaunch — always yields a different one.
//
// 🔴 WHY NOT `windowLabel()` (lib/windowRole.ts). It reads a metadata global that a
// freshly created window has not populated yet and CACHES its first read — so a late
// window can be remembered as 'main' for good. A park written under the wrong label
// would later look like another window's run and never be recovered. The label is taken
// from the async window API instead (the same fix windowState.ts documents), and the
// sync reader below only falls back to `windowLabel()` before that resolves.

import { hasDesktopBridge } from './desktop';
import { windowLabel } from './windowRole';
import type { RunOwner } from '../code/turn/reloadRecovery';

/** One id per page load. A reload mints a new one — that is the whole point. */
export const PAGE_EPOCH = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** Never let a background lookup hang a boot-time effect forever. */
const DEADLINE_MS = 3000;

const withDeadline = <T,>(promise: Promise<T>, fallback: T): Promise<T> =>
    new Promise<T>((resolve) => {
        const timer = setTimeout(() => resolve(fallback), DEADLINE_MS);
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            () => {
                clearTimeout(timer);
                resolve(fallback);
            },
        );
    });

let resolvedLabel: string | null = null;

/** Best-effort, synchronous. Right once `resolveRunOwner()` has been awaited at boot. */
export function currentRunOwner(): RunOwner {
    return { win: resolvedLabel ?? windowLabel(), epoch: PAGE_EPOCH };
}

/** The AUTHORITATIVE owner of this page: the real window label, resolved asynchronously. */
export async function resolveRunOwner(): Promise<RunOwner> {
    if (!hasDesktopBridge()) return currentRunOwner();
    const label = await withDeadline(
        import('@tauri-apps/api/window').then(({ getCurrentWindow }) => getCurrentWindow().label as string | null),
        null,
    );
    if (typeof label === 'string' && label.length > 0) resolvedLabel = label;
    return currentRunOwner();
}

/** Labels of every window that exists right now, or undefined when they cannot be listed. */
export async function liveWindowLabels(): Promise<ReadonlySet<string> | undefined> {
    if (!hasDesktopBridge()) return undefined;
    return withDeadline<ReadonlySet<string> | undefined>(
        import('@tauri-apps/api/window').then(async ({ getAllWindows }) => new Set((await getAllWindows()).map((window) => window.label))),
        undefined,
    );
}
