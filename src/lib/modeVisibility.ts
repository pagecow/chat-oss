// Which Code modes the mode selector shows — the user's choice (Settings → Agents).
//
// With seven modes, most people use three or four. The setting stores the HIDDEN
// modes, never the visible ones, for two reasons: an empty list is the default
// ("all checked", no migration needed for anyone who saved settings before this
// existed), and a mode added in a later release then APPEARS by default instead of
// being silently absent from everyone's menu.
//
// 🔴 Hiding is about the MENU, not about the mode. A hidden mode is still a real
// mode: a chat that is already in it keeps working and keeps showing its own name
// in the pill (`keep`), the full typed command (`/launch` + Enter) still switches to
// it, and `request_agent_mode` and the "Run + Auto On" buttons still switch modes
// programmatically. Only the dropdown and the `/word` palette stop offering it.
//
// Two things can never be hidden, because either would leave the user with a broken
// control: the DEFAULT mode (new chats start in it — a hidden default would start
// every chat in a mode the menu does not list) and the LAST visible mode (a selector
// with nothing in it).
//
// Pure: no React, no storage — the settings loader, the Settings panel and the
// composer all call into this one file, so the three can never disagree.

import type { CodeMode } from '../code/codeEngineTypes';

/** Only known mode values, once each. "Everything hidden" is not a preference, it is
 *  a broken menu, so it reads as "nothing hidden". */
export const sanitizeHiddenModes = (value: unknown, all: readonly CodeMode[]): CodeMode[] => {
    if (!Array.isArray(value)) return [];
    const known = new Set<string>(all);
    const out: CodeMode[] = [];
    for (const entry of value) {
        if (typeof entry === 'string' && known.has(entry) && !out.includes(entry as CodeMode)) out.push(entry as CodeMode);
    }
    return out.length >= all.length ? [] : out;
};

/** What the settings loader stores: sanitized, and never containing the default mode
 *  (a hand-edited or older value must not strand new chats in a hidden mode). */
export const normalizeHiddenModes = (value: unknown, all: readonly CodeMode[], defaultMode: CodeMode): CodeMode[] =>
    sanitizeHiddenModes(value, all).filter((mode) => mode !== defaultMode);

export interface VisibleModesOptions {
    /** The surface's own restriction — Remix offers no Orchestrate or Launch. */
    allowed?: readonly CodeMode[];
    /** A mode that stays offered whatever the user hid: the chat's CURRENT mode, so the
     *  pill names it correctly and the menu can show the check mark. */
    keep?: CodeMode;
}

/** The modes a menu should offer, in the canonical order of `all`. Never empty. */
export const visibleModes = (
    all: readonly CodeMode[],
    hidden: readonly CodeMode[] | undefined,
    options: VisibleModesOptions = {},
): CodeMode[] => {
    const hide = new Set(hidden ?? []);
    const offered = options.allowed ? all.filter((mode) => options.allowed!.includes(mode)) : [...all];
    // Every mode this surface offers is hidden (a Remix menu when the user hid all four of its modes):
    // ignore the preference for this surface. Checked BEFORE `keep` is applied — keeping the current
    // mode would otherwise leave a one-item menu that cannot switch to anything.
    if (offered.every((mode) => hide.has(mode))) return offered;
    return offered.filter((mode) => !hide.has(mode) || mode === options.keep);
};

/** May this mode be unchecked in Settings right now? */
export const canHideMode = (
    mode: CodeMode,
    hidden: readonly CodeMode[],
    all: readonly CodeMode[],
    defaultMode: CodeMode,
): boolean => {
    if (mode === defaultMode) return false;
    if (hidden.includes(mode)) return true; // already hidden — showing it again is always fine
    const stillVisible = all.filter((entry) => !hidden.includes(entry)).length;
    return stillVisible > 1;
};

/** The hidden list after the user checks or unchecks one mode. An illegal request
 *  (hiding the default, or the last visible mode) changes nothing. */
export const setModeHidden = (
    hidden: readonly CodeMode[],
    mode: CodeMode,
    hide: boolean,
    all: readonly CodeMode[],
    defaultMode: CodeMode,
): CodeMode[] => {
    const without = hidden.filter((entry) => entry !== mode);
    if (!hide) return without;
    if (!canHideMode(mode, hidden, all, defaultMode)) return [...hidden];
    // Keep the canonical order so two equal choices serialize identically.
    return all.filter((entry) => entry === mode || without.includes(entry));
};
