// ── The Code app's IDE view — pure model ─────────────────────────────────────
//
// Everything here is dependency-free so `npx tsx ideModel.test.ts` pins it
// without React, Monaco or the desktop bridge. The React side (useCodeSession,
// CodeSection, IdeEditor) only wires these to state.
//
// Three different "this file needs your attention" signals exist in the IDE,
// and they must never be conflated (the Agent view's single `dirty` flag used
// to cover two of them):
//
//   1. git decorations  — M/A/D/U/? from `git status` (what VS Code shows).
//      Covers manual edits too; clears on commit.
//   2. agent unviewed   — the AGENT changed the file this session and the user
//      has not opened it since. Clears when the user views it, or once git no
//      longer lists the file (committed/reverted).
//   3. unsaved buffer   — the editor's buffer differs from what is on disk
//      (`content !== disk`). Clears on save. This is the only one that can lose
//      work, so it is the one that gates close-confirm and auto-save.

import type { GitStatusEntry } from '../lib/desktop';
import { toPosix } from '../lib/paths';

export type CodeLayoutMode = 'agent' | 'ide';

export const CODE_LAYOUT_KEY = 'chatoss.code.layoutMode.v1';

export const loadLayoutMode = (): CodeLayoutMode => {
    try {
        return localStorage.getItem(CODE_LAYOUT_KEY) === 'ide' ? 'ide' : 'agent';
    } catch {
        return 'agent';
    }
};

export const saveLayoutMode = (mode: CodeLayoutMode): void => {
    try {
        localStorage.setItem(CODE_LAYOUT_KEY, mode);
    } catch {
        // non-essential UI state — ignore.
    }
};

// ── Tabs ─────────────────────────────────────────────────────────────────────

/** One open editor tab. `baseline` is the on-disk content when the file was
 *  opened or last saved by hand (the Changes/Diff view compares against it, so
 *  an agent edit still reads as a diff); `disk` is the last content READ from
 *  disk, which is what "unsaved" is measured against. */
export interface EditorTab {
    path: string;
    name: string;
    baseline: string;
    disk: string;
    content: string;
    /** True while the buffer has edits that are not on disk. */
    unsaved: boolean;
    /** The agent (or anything else) rewrote the file on disk while this tab
     *  held unsaved edits — the user must choose whose version wins. */
    changedOnDisk: boolean;
}

export const makeTab = (path: string, content: string): EditorTab => ({
    path,
    name: toPosix(path).split('/').filter(Boolean).pop() ?? path,
    baseline: content,
    disk: content,
    content,
    unsaved: false,
    changedOnDisk: false,
});

export const closeOtherTabsIn = (tabs: EditorTab[], keepPath: string): EditorTab[] =>
    tabs.filter((entry) => entry.path === keepPath || entry.unsaved);

/** Bulk close never discards a dirty buffer. */
export const closeSavedTabsIn = (tabs: EditorTab[]): EditorTab[] => tabs.filter((entry) => entry.unsaved);

export const activeAfterBulkClose = (remaining: EditorTab[], activePath: string | null, preferredPath?: string): string | null => {
    if (activePath && remaining.some((entry) => entry.path === activePath)) return activePath;
    if (preferredPath && remaining.some((entry) => entry.path === preferredPath)) return preferredPath;
    return remaining[0]?.path ?? null;
};

/** Add `tab` or replace the entry with the same path, keeping the list order. */
export const upsertTab = (tabs: EditorTab[], tab: EditorTab): EditorTab[] => {
    const index = tabs.findIndex((entry) => entry.path === tab.path);
    if (index === -1) return [...tabs, tab];
    const next = tabs.slice();
    next[index] = tab;
    return next;
};

export const closeTabIn = (tabs: EditorTab[], path: string): EditorTab[] => tabs.filter((entry) => entry.path !== path);

/** The tab to activate after `closing` goes away: the one to its right, else
 *  the one to its left, else null. */
export const neighborTabPath = (tabs: EditorTab[], closing: string): string | null => {
    const index = tabs.findIndex((entry) => entry.path === closing);
    if (index === -1) return tabs.length > 0 ? tabs[tabs.length - 1].path : null;
    const remaining = closeTabIn(tabs, closing);
    if (remaining.length === 0) return null;
    const right = remaining[index];
    return (right ?? remaining[index - 1]).path;
};

/** Apply an edit to one tab's buffer. */
export const withContent = (tab: EditorTab, content: string): EditorTab => ({
    ...tab,
    content,
    unsaved: content !== tab.disk,
});

/** The user saved: disk, baseline and buffer agree again. */
export const savedTab = (tab: EditorTab): EditorTab => ({
    ...tab,
    disk: tab.content,
    baseline: tab.content,
    unsaved: false,
    changedOnDisk: false,
});

/**
 * The file was rewritten on disk (an agent edit, a `git checkout`, …) and
 * `onDisk` is what is there now.
 *
 * Clean buffer ⇒ adopt the new content (the editor shows the agent's edit
 * live, and the Changes view still diffs against `baseline`). Dirty buffer ⇒
 * keep the user's edits and flag the conflict — silently overwriting typed
 * work is the one thing this must never do.
 */
export const diskChanged = (tab: EditorTab, onDisk: string): EditorTab => {
    if (!tab.unsaved) {
        return { ...tab, disk: onDisk, content: onDisk, unsaved: false, changedOnDisk: false };
    }
    // The new disk content may be EXACTLY what the user typed (rare, but possible
    // when the agent writes the same text): the buffer then agrees with disk again
    // and the tab must stop reading as unsaved.
    return {
        ...tab,
        disk: onDisk,
        unsaved: tab.content !== onDisk,
        changedOnDisk: onDisk !== tab.content,
    };
};

/** "Revert to saved" — write the baseline back over the buffer. The baseline has
 *  just been written to disk by the caller, so `disk` moves with it (otherwise
 *  the tab would read as unsaved forever). */
export const revertedTab = (tab: EditorTab): EditorTab => ({
    ...tab,
    content: tab.baseline,
    disk: tab.baseline,
    unsaved: false,
    changedOnDisk: false,
});

/** "Use the disk version" in the conflict banner — discards the typed edits. */
export const takeDiskVersion = (tab: EditorTab): EditorTab => ({
    ...tab,
    content: tab.disk,
    baseline: tab.disk,
    unsaved: false,
    changedOnDisk: false,
});

// ── Agent-edited, not yet viewed ─────────────────────────────────────────────

export const UNVIEWED_KEY = 'chatoss.code.unviewed.v1';

export type UnviewedByRoot = Record<string, string[]>;

export const loadUnviewed = (): UnviewedByRoot => {
    try {
        const raw = localStorage.getItem(UNVIEWED_KEY);
        const parsed = raw ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== 'object') return {};
        const out: UnviewedByRoot = {};
        for (const [root, list] of Object.entries(parsed as Record<string, unknown>)) {
            if (Array.isArray(list)) out[root] = list.filter((p): p is string => typeof p === 'string');
        }
        return out;
    } catch {
        return {};
    }
};

export const saveUnviewed = (byRoot: UnviewedByRoot): void => {
    try {
        localStorage.setItem(UNVIEWED_KEY, JSON.stringify(byRoot));
    } catch {
        // non-essential UI state — ignore.
    }
};

/** Record that the agent edited `paths` under `root` (absolute paths). */
export const markUnviewed = (byRoot: UnviewedByRoot, root: string, paths: string[]): UnviewedByRoot => {
    if (paths.length === 0) return byRoot;
    const existing = new Set(byRoot[root] ?? []);
    for (const path of paths) existing.add(path);
    return { ...byRoot, [root]: [...existing] };
};

/** The user viewed `path` under `root` — its dot is done. */
export const clearUnviewed = (byRoot: UnviewedByRoot, root: string, path: string): UnviewedByRoot => {
    const list = byRoot[root];
    if (!list || !list.includes(path)) return byRoot;
    const next = list.filter((entry) => entry !== path);
    const out = { ...byRoot };
    if (next.length === 0) delete out[root];
    else out[root] = next;
    return out;
};

/**
 * Drop unviewed entries git no longer lists as changed (the agent committed
 * or reverted them) — only when the folder IS a repo, because an empty status
 * for a plain folder must not read as "everything committed".
 */
export const pruneUnviewed = (
    byRoot: UnviewedByRoot,
    root: string,
    isRepo: boolean,
    status: GitStatusEntry[],
    joinPath: (root: string, relative: string) => string,
): UnviewedByRoot => {
    const list = byRoot[root];
    if (!list || list.length === 0) return byRoot;
    if (!isRepo) return byRoot;
    const changed = new Set(status.map((entry) => joinPath(root, toPosix(entry.path))));
    const next = list.filter((path) => changed.has(path));
    if (next.length === list.length) return byRoot;
    const out = { ...byRoot };
    if (next.length === 0) delete out[root];
    else out[root] = next;
    return out;
};

// ── Explorer decorations ─────────────────────────────────────────────────────

export interface FileDecoration {
    /** The git letter shown at the right of the row: M, A, D, R, C, U or ?.
     *  A conflicted path reads U; an untracked one reads ?. */
    git?: 'M' | 'A' | 'D' | 'R' | 'C' | 'U' | '?';
    /** The agent changed this file and the user has not viewed it yet. */
    unviewed?: boolean;
}

/** A request to reveal one project-search hit in Monaco. The id makes repeated
 *  clicks on the same match distinct, while the path lets the editor wait until
 *  the requested file is the one actually mounted. */
export interface SearchRevealRequest {
    id: number;
    path: string;
    lineNumber: number;
    column: number;
    endColumn: number;
}

/** "This file needs your attention" signals, never conflated — see the block comment above. */

/**
 * The agent-edit events a turn has not reported yet. `seen` is the turn's
 * memory: a file edited five times in one turn is ONE new event (one tab, one
 * follow), not five. Content rides along so the IDE fills the tab from the
 * executor's own `after` text instead of a second disk read.
 */
export const freshAgentEdits = (
    seen: Set<string>,
    changes: { path: string; after: string }[],
): { path: string; content: string | null }[] =>
    changes
        .filter((change) => !seen.has(change.path))
        .map((change) => ({ path: change.path, content: change.after ?? null }));

/**
 * 🎯 WHOSE EDITOR IS THIS? Does an agent edit belong in the editor column the
 * user is looking at?
 *
 * ONE engine runs EVERY code chat — the one on screen, every background chat,
 * and every sub-agent of both — over ONE session, so `noteAgentEdits` fires for
 * all of them. Ungated, a background chat's turn opened ITS files as tabs in the
 * strip the user was reading and (Follow on) pulled the editor away mid-edit.
 *
 * The chat on screen owns the column, and so do the sub-agents IT spawned —
 * watching an orchestrated run change files is the whole point of the strip. A
 * sub-agent of a DIFFERENT chat does not, and neither does any other chat: those
 * edits land on disk only. With no chat on screen (a closed project) nothing owns
 * the column.
 */
export const agentEditOwnsEditor = (
    edit: { chatId: string; orchestratorId?: string | null },
    shownChatId: string | null,
): boolean => {
    if (!shownChatId) return false;
    if (edit.chatId === shownChatId) return true;
    return !!edit.orchestratorId && edit.orchestratorId === shownChatId;
};

/** A CSS-safe modifier for a git letter ('?' → 'untracked'). */
export const gitLetterClass = (letter: string): string => (letter === '?' ? 'untracked' : letter.toLowerCase());

/**
 * Does an agent edit OPEN A TAB? Only in IDE view.
 *
 * Agent view is chat-first and must stay exactly as it was: an agent edit there
 * only refreshes the file the user already had open (useChat's reflectEdits →
 * reloadOpenFile). Opening tabs in Agent view would also make the drawer-reveal
 * effect fire, popping the editor open on every edit while the agent works.
 */
export const agentEditsOpenTabs = (mode: CodeLayoutMode): boolean => mode === 'ide';

/** The single git letter for a porcelain entry. */
export const gitLetterFor = (entry: GitStatusEntry): FileDecoration['git'] => {
    if (entry.untracked) return '?';
    if (entry.conflicted) return 'U';
    const letters = [entry.worktree, entry.index];
    for (const letter of letters) {
        if (letter === 'M' || letter === 'A' || letter === 'D' || letter === 'R' || letter === 'C') return letter;
    }
    return 'M';
};

/** Build the per-absolute-path decoration map the Explorer renders. */
export const decorationsFor = (
    root: string,
    status: GitStatusEntry[],
    unviewed: string[],
    joinPath: (root: string, relative: string) => string,
): Record<string, FileDecoration> => {
    const out: Record<string, FileDecoration> = {};
    for (const entry of status) {
        const absolute = joinPath(root, toPosix(entry.path));
        out[absolute] = { git: gitLetterFor(entry) };
        if (entry.originalPath) {
            out[joinPath(root, toPosix(entry.originalPath))] = { git: gitLetterFor(entry) };
        }
    }
    for (const path of unviewed) {
        out[path] = { ...out[path], unviewed: true };
    }
    return out;
};

/** The decoration shown on an editor TAB: unviewed dot, else the git letter's
 *  colour (so a tab for a committed file is plain). */
export const tabDecorationFor = (path: string, decorations: Record<string, FileDecoration>): FileDecoration => decorations[path] ?? {};

// ── IDE layout math ──────────────────────────────────────────────────────────

/** The IDE chat column's preferred width (mirrors --code-ide-chat-w). */
export const IDE_CHAT_W = 440;
/** Below this the chat composer's controls collide (same floor as --code-chat-min). */
export const IDE_CHAT_MIN = 360;
/** Room the editor column keeps for the tab strip + Monaco (never crushed to 0). */
export const IDE_EDITOR_MIN = 400;
/** The Explorer's default and minimum width (mirrors --code-ide-sidebar-w). */
export const IDE_SIDEBAR_W = 300;
export const IDE_SIDEBAR_MIN = IDE_SIDEBAR_W;
/** A hard ceiling for unusually large monitors; the live window usually caps lower. */
export const IDE_SIDEBAR_MAX = 720;
/** Keep a narrow-window overlay from covering the entire editor. */
export const IDE_SIDEBAR_OVERLAY_GUTTER = 80;
/** At narrower widths the Explorer becomes an overlay instead of crushing either
 *  remaining column. 720px (the window minimum) still fits 360 editor + 360 chat. */
export const IDE_SIDE_BY_SIDE_MIN = IDE_SIDEBAR_W + IDE_EDITOR_MIN + IDE_CHAT_MIN;

export const clampIdeChatW = (width: number, windowWidth: number, sidebarW: number): number => {
    const max = Math.max(IDE_CHAT_MIN, windowWidth - sidebarW - IDE_EDITOR_MIN);
    return Math.min(Math.max(width, IDE_CHAT_MIN), max);
};

/** Maximum useful Explorer width at this window size. In the narrow overlay the
 *  chat/editor floors are already protected by taking the Explorer out of flow,
 *  so the panel may grow up to the window minus a small dismissal gutter. */
export const ideSidebarMaxFor = (windowWidth: number, chatHidden = false): number => {
    const width = Math.max(0, windowWidth);
    const defaultTracks = IDE_SIDEBAR_MIN + IDE_EDITOR_MIN + (chatHidden ? 0 : IDE_CHAT_MIN);
    const available = !chatHidden && width < defaultTracks
        ? width - IDE_SIDEBAR_OVERLAY_GUTTER
        : width - IDE_EDITOR_MIN - (chatHidden ? 0 : IDE_CHAT_MIN);
    return Math.max(IDE_SIDEBAR_MIN, Math.min(IDE_SIDEBAR_MAX, available));
};

export const clampIdeSidebarW = (width: number, windowWidth = Number.POSITIVE_INFINITY, chatHidden = false): number => {
    const preferred = Number.isFinite(width) ? width : IDE_SIDEBAR_W;
    return Math.min(ideSidebarMaxFor(windowWidth, chatHidden), Math.max(IDE_SIDEBAR_MIN, preferred));
};

export interface IdeColumnLayout {
    /** Width of the in-flow grid track (0 while collapsed or overlaying). */
    sidebar: number;
    /** Visible Explorer panel width, including while it is an overlay. */
    sidebarWidth: number;
    editor: number;
    chat: number;
    /** The Explorer is open, but floats over the editor instead of taking a track. */
    sidebarOverlay: boolean;
}

/** Allocate all three IDE tracks from ONE calculation.
 *
 * The Explorer has a user-resizable panel width with a 300px floor. The chat
 * absorbs the remaining constraint and the editor always keeps IDE_EDITOR_MIN
 * (including at the app's 720px minimum). Below the side-by-side room required
 * by the CURRENT Explorer width, the Explorer becomes an overlay instead of
 * being crushed. */
export const ideColumnLayoutFor = (
    windowWidth: number,
    preferredChatW: number,
    sidebarCollapsed: boolean,
    chatHidden: boolean,
    preferredSidebarW = IDE_SIDEBAR_W,
): IdeColumnLayout => {
    const width = Math.max(0, windowWidth);
    const chatVisible = !chatHidden;
    const requestedSidebar = clampIdeSidebarW(preferredSidebarW, width, chatHidden);
    const sideBySideMin = requestedSidebar + IDE_EDITOR_MIN + (chatVisible ? IDE_CHAT_MIN : 0);
    const sidebarOverlay = !sidebarCollapsed && chatVisible && width < sideBySideMin;
    const sidebarWidth = sidebarOverlay
        ? Math.min(requestedSidebar, Math.max(0, width - IDE_SIDEBAR_OVERLAY_GUTTER))
        : requestedSidebar;
    const sidebar = sidebarCollapsed || sidebarOverlay
        ? 0
        : Math.min(sidebarWidth, Math.max(0, width - IDE_EDITOR_MIN));
    const chat = chatVisible ? clampIdeChatW(preferredChatW, width, sidebar) : 0;
    return { sidebar, sidebarWidth, editor: Math.max(0, width - sidebar - chat), chat, sidebarOverlay };
};

// ── Editor display preferences ───────────────────────────────────────────────

export type IdeMinimapMode = 'auto' | 'on' | 'off';
export const IDE_MINIMAP_KEY = 'chatoss.code.ide.minimap.v1';
/** Below this, the minimap spends too much of the usable editor column. */
export const IDE_MINIMAP_AUTO_MIN = 720;

export const loadIdeMinimapMode = (): IdeMinimapMode => {
    try {
        const value = localStorage.getItem(IDE_MINIMAP_KEY);
        return value === 'on' || value === 'off' ? value : 'auto';
    } catch {
        return 'auto';
    }
};

export const saveIdeMinimapMode = (mode: IdeMinimapMode): void => {
    try {
        localStorage.setItem(IDE_MINIMAP_KEY, mode);
    } catch {
        // A display preference is non-essential; private storage must not break the editor.
    }
};

export const nextIdeMinimapMode = (mode: IdeMinimapMode): IdeMinimapMode =>
    mode === 'auto' ? 'on' : mode === 'on' ? 'off' : 'auto';

export const ideMinimapVisible = (mode: IdeMinimapMode, editorWidth: number): boolean =>
    mode === 'on' || (mode === 'auto' && editorWidth >= IDE_MINIMAP_AUTO_MIN);

// ── Follow-the-agent ─────────────────────────────────────────────────────────

export type FollowMode = 'on' | 'paused' | 'off';

/** A manual tab activation while a run is in flight pauses follow for the rest
 *  of the turn; an explicit eye click is the only thing that turns it off. */
export const nextFollowOnTabClick = (mode: FollowMode, running: boolean): FollowMode => {
    if (!running) return mode;
    return mode === 'on' ? 'paused' : mode;
};

/** When a run ends, a paused follow re-arms; an off one stays off. */
export const nextFollowOnRunEnd = (mode: FollowMode): FollowMode => (mode === 'paused' ? 'on' : mode);
