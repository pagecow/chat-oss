import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { Terminal as XtermTerminal } from '@xterm/xterm';
import type { FitAddon as XtermFitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { hasDesktopBridge, readFile, readFileInProject, setProjectRoot as setDesktopProjectRoot, writeFile, writeFileInProject, type GitStatusResponse } from '../lib/desktop';
import { cachedGitListBranches, peekCachedBranches } from '../lib/gitCache';
import { toPosix } from '../lib/paths';
import {
    agentEditsOpenTabs,
    clearUnviewed,
    closeOtherTabsIn,
    closeSavedTabsIn,
    activeAfterBulkClose,
    closeTabIn,
    type CodeLayoutMode,
    diskChanged,
    type EditorTab,
    loadLayoutMode,
    loadUnviewed,
    makeTab,
    markUnviewed,
    neighborTabPath,
    nextFollowOnRunEnd,
    nextFollowOnTabClick,
    type FollowMode,
    pruneUnviewed,
    revertedTab,
    savedTab,
    saveLayoutMode,
    saveUnviewed,
    takeDiskVersion,
    type UnviewedByRoot,
    upsertTab,
    withContent,
} from './ideModel';
import { ptyKill, ptyResize, ptySpawn, ptyWrite, terminalReportStats, type PtySpawnOptions } from '../lib/pty';
import { ABORTED, raceTimeout, TIMED_OUT } from '../lib/launchSubmit';
import { advancePaintWatch, freshPaintWatch, type PaintWatchState } from '../lib/terminalPaint';
import { agentChangeRanges, type AgentEditSnapshot } from './agentChanges';
import { agentChangeNarrative } from './agentNotesModel';
import { makeFrameLiveness, readPaintSample, ungateRenderer } from '../lib/terminalPaintDom';

// 🔴 Bounded (scripts/check-unraced-invokes.mjs guards this): every spawn is a
// Tauri IPC await, and an unraced one is the v1.14.3 hang class — a spawn that
// never lands must fail visibly, not park the Code section's terminal setup
// forever. Same budget as the Launch path's SPAWN_TIMEOUT_MS.
const PTY_SPAWN_TIMEOUT_MS = 30_000;

/**
 * ptySpawn raced against PTY_SPAWN_TIMEOUT_MS — with the leak plugged.
 *
 * 🔴 raceTimeout never cancels the work it stops waiting for. A spawn that
 * lands AFTER the race gave up still creates a live login shell, and because
 * the caller already took the TIMED_OUT branch nobody holds its id: no unmount
 * or project-switch cleanup ever kills it, and it outlives the session as an
 * orphan. So the raw promise is held here and a late arrival is killed on the
 * spot. Both spawn sites (the visible terminal and the hidden echo shell) go
 * through this so neither can drift back to the leaking shape.
 */
const spawnPtyBounded = async (options: PtySpawnOptions): Promise<string | typeof ABORTED | typeof TIMED_OUT> => {
    let gaveUp = false;
    const spawnP = ptySpawn(options);
    void spawnP
        .then((id) => {
            if (gaveUp) void ptyKill(id, 'spawn timed out').catch(() => {});
        })
        .catch(() => {
            /* the raced await below surfaces the rejection to the caller */
        });
    const spawned = await raceTimeout(spawnP, PTY_SPAWN_TIMEOUT_MS);
    if (spawned === ABORTED || spawned === TIMED_OUT) gaveUp = true;
    return spawned;
};

// The Code section's WORKSPACE state — everything that is NOT the agent chat
// engine: which project folder is open, the file currently shown in the work
// area, the active work-area tab, and the live terminal.
//
// This lives at the app root (App.tsx), exactly like the Kanban store, so it
// survives a section switch: <CodeSection> unmounts when you flip to Chat, but a
// running terminal (and any in-flight agent run) must not be torn down with it.
// The agent chat engine is a separate hook (useChat); both are threaded into
// <CodeSection> as props.
//
// The terminal — BOTH the PTY process AND its xterm.js instance — is owned HERE,
// keyed on `projectRoot`, so it only ever re-roots on a genuine project switch,
// never as a side effect of <CodeSection> mounting/unmounting. The xterm's DOM
// lives in an off-screen (but real-sized, measurable) holder attached to
// document.body; PTY output streams into that ONE xterm for the session's whole
// life. <Terminal> is a thin VIEW that re-parents the xterm's mount element into
// its host on attach and parks it back in the holder on detach — the terminal's
// screen state, scrollback, and cursor survive intact with NO byte replay.
// (An earlier design buffered the raw output and replayed it into a fresh xterm
// per view mount — that replayed every historical prompt redraw and every
// resize-time reflow verbatim, rendering as stacked, wrongly-wrapped prompt
// garbage. Don't go back to replaying raw PTY bytes; the xterm instance IS the
// terminal state, so keep it alive instead.)

const RECENT_KEY = 'chatoss.code.recentProjects.v1';
const OPEN_PROJECT_KEY = 'chatoss.code.openProject.v1';
// 🔴 Bumped v1 → v2 deliberately. v1 could persist an INESCAPABLE fullscreen
// (the only exit control was painted under the panel — see
// .code-fullscreen-exit-corner in code.css), so every launch reopened Code
// trapped. Bumping the key is the migration: trapped installs come back in the
// normal layout instead of inheriting the stuck flag. Exported because
// CodeSection writes this key too — one literal, not two that can drift apart.
export const CODE_FULLSCREEN_KEY = 'chatoss.code.isFullScreen.v2';
const MAX_RECENT = 10;

// Create reuses the Code engine, so it needs its own session-scoped localStorage
// keys (otherwise the two would fight over the same open-project/recent list).
// useCodeSession accepts a keys bundle; Code uses the defaults above, Create
// passes the create_* variants.
export interface CodeSessionKeys {
    recentKey: string;
    openProjectKey: string;
    fullScreenKey: string;
}

const CODE_KEYS: CodeSessionKeys = {
    recentKey: RECENT_KEY,
    openProjectKey: OPEN_PROJECT_KEY,
    fullScreenKey: CODE_FULLSCREEN_KEY,
};

const loadFullScreen = (fullScreenKey: string): boolean => {
    try {
        return localStorage.getItem(fullScreenKey) === '1';
    } catch {
        return false;
    }
};

const saveFullScreen = (fullScreenKey: string, value: boolean): void => {
    try {
        localStorage.setItem(fullScreenKey, value ? '1' : '0');
    } catch {
        // non-essential UI state — ignore.
    }
};

// Light is the app default; match the work-area pane background (no seam).
// Exported so TerminalHistory can reuse the exact same themes for its
// read-only history xterm.
export const TERMINAL_LIGHT_THEME = {
    background: '#ffffff',
    foreground: '#1f2328',
    cursor: '#1f2328',
    cursorAccent: '#ffffff',
    selectionBackground: '#b4d5fe',
    // 🔴 The 16 ANSI colours, spelled out for BOTH themes. xterm.js's built-in
    // palette is tuned for a dark background, so on this white one its yellow and
    // cyan are nearly invisible — and light is the app default. These are the
    // GitHub-light ramp: darkened until every one of them is readable on #ffffff.
    black: '#1f2328',
    red: '#c4271c',
    green: '#1a7f37',
    yellow: '#9a6700',
    blue: '#0550ae',
    magenta: '#8250df',
    cyan: '#106b74',
    white: '#6e7781',
    brightBlack: '#57606a',
    brightRed: '#a40e26',
    brightGreen: '#116329',
    brightYellow: '#7d4e00',
    brightBlue: '#0a3069',
    brightMagenta: '#6639ba',
    brightCyan: '#0b525b',
    // 🔴 ANSI 15 ("bright white") MUST BE WHITE, even in the light theme. A
    // full-screen TUI picks its colour scheme at boot from the background this
    // terminal reports (OSC 11): on a light terminal OpenCode chooses its light
    // scheme and paints its whole background with colour 15. Remapping 15 to a
    // dark grey (v1.15.1, "for readability on white") turned that into a dark
    // terminal with near-invisible text; a blue-grey (#c9d1d9) turned it into a
    // blue-grey terminal. Only the CHROMATIC colours above are darkened for the
    // white background — 15 stays #ffffff so a light-mode terminal is light.
    brightWhite: '#ffffff',
};

export const TERMINAL_DARK_THEME = {
    background: '#0d0d0d',
    foreground: '#ededed',
    cursor: '#ededed',
    cursorAccent: '#0d0d0d',
    selectionBackground: '#264f78',
    black: '#3b4048',
    red: '#e06c75',
    green: '#98c379',
    yellow: '#e5c07b',
    blue: '#61afef',
    magenta: '#c678dd',
    cyan: '#56b6c2',
    white: '#dcdfe4',
    brightBlack: '#5c6370',
    brightRed: '#ff7b86',
    brightGreen: '#b5e890',
    brightYellow: '#ffd88b',
    brightBlue: '#7cc4ff',
    brightMagenta: '#e39bf5',
    brightCyan: '#6fd8e3',
    brightWhite: '#ffffff',
};

function base64ToBytes(b64: string): Uint8Array {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

// The session-owned terminal DOM: `mount` is the element xterm opened into,
// moved between the off-screen `holder` (no view) and the live view's host.
interface TerminalDom {
    holder: HTMLDivElement;
    mount: HTMLDivElement;
    term: XtermTerminal;
    fit: XtermFitAddon;
}

export type WorkAreaTab = 'editor' | 'diff' | 'plan' | 'terminal' | 'kanban';

export interface OpenFile {
    path: string;
    name: string;
    // On-disk content captured when the file was opened (or last saved). The Diff
    // tab compares this against `content`, so an agent edit shows up as a diff.
    baseline: string;
    // Current editor content (may be ahead of disk while `dirty`).
    content: string;
    dirty: boolean;
}

/** Which shell the Code section lays out: the chat-first Agent view (default)
 *  or the editor-first IDE view (Explorer | editor tabs | chat, terminal below). */
export type { CodeLayoutMode };

/**
 * How one agent-edit batch relates to the editor column.
 *
 * ONE engine runs EVERY code chat — the one on screen plus every background chat
 * and their sub-agents — over ONE session, so these entry points fire for chats
 * the user is not looking at. `shown` is the caller's answer to "is the column
 * showing the chat this edit came from?" (ideModel.agentEditOwnsEditor). Omitted
 * means yes, which keeps every other caller exactly as it was.
 */
export interface AgentEditContext {
    /** The request prose that produced the edit (the change-note narrative). */
    request?: string | null;
    /** False ⇒ a BACKGROUND chat's edit: it changed the file on disk, but must not
     *  open a tab, pull Follow, drop an unviewed dot or raise the "agent edited N
     *  files" toast in the chat on screen. */
    shown?: boolean;
}

export interface CodeSession {
    projectRoot: string | null;
    /** Current git branch in the open project, or null if not a repo / unknown. */
    gitBranch: string | null;
    recentProjects: string[];
    // The directory the work area (file tree + editor) actually shows: the active
    // chat's worktree when isolated, else projectRoot. Read by WorkArea to root the
    // file tree; kept in sync from useChat's activation effect via setWorkingRoot.
    workingRoot: string | null;
    setWorkingRoot: (root: string | null) => void;
    /** The open editor tabs, in strip order. Stashed per working root. */
    openTabs: EditorTab[];
    /** The tab the editor shows (null when no tab is open). */
    activeTabPath: string | null;
    /** The ACTIVE tab in the legacy single-file shape — `openFile.dirty` keeps its
     *  old meaning ("differs from the content when opened", so an agent edit reads
     *  as a pending change); the IDE's unsaved dot uses `openTabs[i].unsaved`. */
    openFile: OpenFile | null;
    // Increments on every active presentFile call. Lets CodeSection's drawer-reveal
    // effect fire for a re-presented file whose path didn't change (re-opening the
    // already-open file while the drawer is closed). See filePresentedSeq state.
    filePresentedSeq: number;
    activateTab: (path: string) => void;
    /** Close one tab (the UI confirms first when it has unsaved edits). */
    closeTab: (path: string) => void;
    /** Bulk actions preserve every unsaved buffer; no confirmation is bypassed. */
    closeOtherTabs: (path: string) => void;
    closeSavedTabs: () => void;
    closeAllTabs: () => void;
    /** Content setter bound to a tab path (the IDE editor). */
    setTabContent: (path: string, content: string) => void;
    /** Save one tab; no-op when it has no unsaved edits. */
    saveTab: (path: string) => Promise<void>;
    /** Replace a tab's buffer with what is on disk (conflict banner → "Use disk"). */
    takeDiskVersionOf: (path: string) => void;
    /** The agent changed these absolute paths: mark unviewed, open tabs, follow.
     *  `content` (when known) spares a disk read for the new tab's buffer.
     *  `context.shown === false` marks an edit from a chat the editor column is NOT
     *  showing (see AgentEditContext) — it lands on disk and nowhere else. */
    noteAgentEdits: (
        edits: { path: string; content: string | null }[],
        context?: AgentEditContext,
    ) => Promise<void>;
    /** EVERY agent edit, including a second edit to the same file. IDE-only; unlike
     *  noteAgentEdits this channel is deliberately not deduped per path. */
    noteAgentChanges: (
        edits: { path: string; before: string; content: string | null }[],
        context?: AgentEditContext,
    ) => void;
    /** Latest temporary Monaco decorations by absolute path. Not persisted. */
    agentChanges: Record<string, AgentEditSnapshot>;
    dismissAgentChange: (path: string) => void;
    /** Bumps on every noteAgentEdits — drives git-status refreshes and the toast. */
    agentEditSeq: number;
    /** How many files the last agent edit batch touched (the toast's count). */
    agentEditCount: number;
    /** Paths under the working root the agent edited and the user has not viewed. */
    unviewed: string[];
    unviewedByRoot: UnviewedByRoot;
    /** Re-check the unviewed set against git (a committed file drops its dot). */
    pruneUnviewedWith: (status: GitStatusResponse) => void;
    followMode: FollowMode;
    setFollow: (mode: FollowMode) => void;
    /** A tab click while a run is in flight pauses follow for the rest of the run. */
    noteManualTabClick: () => void;
    /** CodeSection reports the engine's running state (run end re-arms follow). */
    noteRunState: (running: boolean) => void;
    /** Agent view (chat-first) or IDE view (editor-first). Persisted per app. */
    layoutMode: CodeLayoutMode;
    setLayoutMode: (mode: CodeLayoutMode) => void;
    tab: WorkAreaTab;
    // The live terminal's PTY session id. A ref, not state, so the agent's
    // run_command can read the current session synchronously without
    // re-rendering; it persists across section switches (see the header comment).
    terminalIdRef: MutableRefObject<string | null>;
    // The AGENT's OWN hidden terminal — a separate PTY the agent's run_command
    // and the post-edit `npx tsc` verify stream into, instead of the user's
    // visible terminal. Keeping the two shells apart means the agent's
    // command echo / output / escape sequences never interleave with the
    // user's interactive prompt (which made the visible terminal "look funny"
    // and mis-formatted). It has NO xterm and is never shown — it only needs
    // to exist so Rust can emit `pty://output/<id>` into it; the bytes go
    // nowhere on the screen. Stays null when the desktop bridge is absent.
    agentPtyIdRef: MutableRefObject<string | null>;
    // True once the session's xterm instance exists — the <Terminal> view attaches
    // when this flips true (it may mount before the async xterm import resolves).
    terminalReady: boolean;
    // Re-parent the session's live xterm into a view's host element; returns a
    // detach that parks it back in the off-screen holder (never disposing it).
    attachTerminal: (host: HTMLElement) => () => void;
    // Re-fit the xterm to its current host and push the size to the PTY. Safe to
    // call any time; no-ops while parked, unmeasurable, or absurdly small
    // (mid-drawer-animation squeezes must not reflow the shell to 2 columns).
    fitTerminal: () => void;
    focusTerminal: () => void;
    openProject: (path: string) => void;
    closeProject: () => void;
    // Drop a folder from the recent-projects list (the sidebar's right-click
    // "Remove from sidebar"). If it's the open project, the caller also closes it.
    removeRecentProject: (path: string) => void;
    // Show a file we already have the content for (FileTree reads it on click).
    presentFile: (path: string, content: string) => void;
    // Read a file from disk and show it (recent-open / programmatic).
    openFilePath: (path: string) => Promise<void>;
    setFileContent: (content: string) => void;
    saveFile: () => Promise<void>;
    revertFile: () => Promise<void>;
    // Re-read the open file from disk (used to reflect an agent edit live).
    reloadOpenFile: () => Promise<void>;
    setTab: (tab: WorkAreaTab) => void;
    // Whether the Code right drawer (file tree + editor/diff/terminal) is open.
    // Read by the agent's per-turn context so it knows whether the workspace is
    // visible — "stated to the conversation." Owned by CodeSection (per-conversation
    // persistence lives there); synced here so runTurn can read it off codeRef.
    rightSidebarOpen: boolean;
    setRightSidebarOpen: (open: boolean) => void;
    // Full-screen work area: the right drawer expands to cover the entire Code shell
    // so the editor/terminal takes the full window. Persisted per session.
    isFullScreen: boolean;
    toggleFullScreen: () => void;
    exitFullScreen: () => void;
}

const loadRecent = (recentKey: string): string[] => {
    try {
        const raw = localStorage.getItem(recentKey);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : [];
    } catch {
        return [];
    }
};

const loadOpenProject = (openProjectKey: string): string | null => {
    try {
        return localStorage.getItem(openProjectKey) || null;
    } catch {
        return null;
    }
};

const baseName = (path: string): string => toPosix(path).split('/').filter(Boolean).pop() ?? path;
void baseName;

export function useCodeSession(keys: CodeSessionKeys = CODE_KEYS): CodeSession {
    const [projectRoot, setProjectRoot] = useState<string | null>(() => loadOpenProject(keys.openProjectKey));
    // The directory the work area (file tree + editor) should actually show: the
    // ACTIVE chat's own worktree when it has one, else the main project root.
    // projectRoot is the GROUPING identity (sidebar, recent-projects, the folder
    // the user "opened"); workingRoot is where files are read/written and where
    // the tree is rooted. Without this split, a worktree chat's agent edits land
    // in the worktree folder while the editor + reloadOpenFile read the MAIN
    // checkout — so agent edits never reflect and manual saves hit the wrong tree.
    // Kept in sync from useChat's activation effect (it knows the active
    // conversation's worktreePath); defaults to projectRoot when no chat is
    // isolated.
    const [workingRoot, setWorkingRoot] = useState<string | null>(null);
    const [gitBranch, setGitBranch] = useState<string | null>(null);
    const [recentProjects, setRecentProjects] = useState<string[]>(() => loadRecent(keys.recentKey));
    // ── IDE tabs ── The open editor tabs (strip order) and which one is active.
    // `openFile` below is DERIVED from these in the legacy single-file shape, so
    // every Agent-view caller (presentFile / setFileContent / saveFile / revertFile /
    // reloadOpenFile / the drawer's FileTree) keeps working unchanged.
    const [openTabs, setOpenTabs] = useState<EditorTab[]>([]);
    const [activeTabPath, setActiveTabPath] = useState<string | null>(null);
    const openTabsRef = useRef<EditorTab[]>([]);
    useEffect(() => {
        openTabsRef.current = openTabs;
    }, [openTabs]);
    const activeTabPathRef = useRef<string | null>(null);
    useEffect(() => {
        activeTabPathRef.current = activeTabPath;
    }, [activeTabPath]);
    // Per-root stash for the tab sets — see the workingRoot effect below.
    const tabsByRootRef = useRef<Record<string, { tabs: EditorTab[]; active: string | null }>>({});
    const lastTabsRootRef = useRef<string>('');
    // Agent-edited-but-not-viewed paths, persisted per root.
    const [unviewedByRoot, setUnviewedByRoot] = useState<UnviewedByRoot>(() => loadUnviewed());
    const activeRootRef = useRef<string>('');
    useEffect(() => {
        activeRootRef.current = workingRoot ?? projectRoot ?? '';
    }, [workingRoot, projectRoot]);
    // Follow-the-agent: 'on' brings the newest agent-edited tab to the front;
    // a manual tab click 'pauses' it for the rest of the run; the eye turns it 'off'.
    const [followMode, setFollowModeState] = useState<FollowMode>(() => {
        // Persisted: a user who turned the eye off doesn't want it back on every launch.
        try {
            return localStorage.getItem('chatoss.code.follow.v1') === 'off' ? 'off' : 'on';
        } catch {
            return 'on';
        }
    });
    const followRef = useRef<FollowMode>(followMode);
    useEffect(() => {
        followRef.current = followMode;
        try {
            // Only the user's explicit choice persists (a turn-scoped 'paused' is 'on').
            localStorage.setItem('chatoss.code.follow.v1', followMode === 'off' ? 'off' : 'on');
        } catch {
            // non-essential UI state — ignore.
        }
    }, [followMode]);
    const isRunningRef = useRef(false);
    const [agentEditSeq, setAgentEditSeq] = useState(0);
    const [agentEditCount, setAgentEditCount] = useState(0);
    const [agentChanges, setAgentChanges] = useState<Record<string, AgentEditSnapshot>>({});
    const agentChangesRef = useRef<Record<string, AgentEditSnapshot>>({});
    // Latest content PROCESSED per path, independent of visible decorations. The
    // executor reports its whole per-path history after every tool call; without
    // this separate ledger, dismissing a highlight would make an unchanged edit
    // look new again when the agent touches a different file.
    const agentAfterByPathRef = useRef<Record<string, string>>({});
    const agentChangeSeqRef = useRef(0);
    const dismissAgentChange = useCallback((path: string) => {
        const next = { ...agentChangesRef.current };
        delete next[path];
        agentChangesRef.current = next;
        setAgentChanges(next);
    }, []);
    // Bumped every time presentFile runs. The CodeSection effect that auto-reveals
    // the right drawer keys off [openFile?.path, filePresentedSeq] — path ALONE is
    // not enough: re-clicking the SAME file that's already open (e.g. one restored
    // from a prior session while the drawer was closed) doesn't change the path, so
    // a path-only dependency wouldn't re-fire and the drawer would never open. The
    // seq changes on every active present, so the effect fires even for a repeat.
    // It does NOT change on a passive restore (openFile set from persisted state on
    // mount), so skipFirstFileOpenRef still suppresses the spurious remount open.
    const [filePresentedSeq, setFilePresentedSeq] = useState(0);
    const [tab, setTab] = useState<WorkAreaTab>('editor');
    const [layoutMode, setLayoutModeState] = useState<CodeLayoutMode>(() => loadLayoutMode());
    const setLayoutMode = useCallback((mode: CodeLayoutMode) => {
        setLayoutModeState(mode);
        saveLayoutMode(mode);
    }, []);
    // A ref mirror for callbacks that must not be re-created (and must not go stale
    // between a render and a promise): noteAgentEdits is the important one — only the
    // IDE opens tabs for agent edits. Agent view must stay exactly as it always was.
    const layoutModeRef = useRef<CodeLayoutMode>(layoutMode);
    useEffect(() => {
        layoutModeRef.current = layoutMode;
    }, [layoutMode]);
    const [rightSidebarOpen, setRightSidebarOpen] = useState(false);
    // Full-screen editor/terminal overlay. We stash the sidebar state just before
    // entering so exiting full screen restores the previous layout.
    const [isFullScreen, setIsFullScreen] = useState(() => loadFullScreen(keys.fullScreenKey));

    const terminalIdRef = useRef<string | null>(null);
    // The agent's hidden PTY (separate from the user's visible terminal). See
    // the interface comment — no xterm, never shown; only the agent's commands
    // echo here. Re-rooted on project switch, like the user's terminal.
    const agentPtyIdRef = useRef<string | null>(null);
    const terminalDomRef = useRef<TerminalDom | null>(null);
    const [terminalReady, setTerminalReady] = useState(false);

    // The legacy single-file view of the ACTIVE tab. `dirty` keeps its historic
    // meaning — "differs from the content when it was opened or last saved by
    // hand" — because the Agent view's Diff tab and the Changes toolbar dot are
    // built on it (an agent edit to the open file reads as a pending change).
    const activeTab = activeTabPath ? openTabs.find((entry) => entry.path === activeTabPath) ?? null : null;
    const openFile: OpenFile | null = activeTab
        ? {
              path: activeTab.path,
              name: activeTab.name,
              baseline: activeTab.baseline,
              content: activeTab.content,
              dirty: activeTab.content !== activeTab.baseline,
          }
        : null;
    const openFileRef = useRef<OpenFile | null>(null);
    useEffect(() => {
        openFileRef.current = openFile;
    }, [openFile]);

    // Persist the unviewed set whenever it changes (survives a restart).
    useEffect(() => {
        saveUnviewed(unviewedByRoot);
    }, [unviewedByRoot]);

    const unviewed = unviewedByRoot[activeRootRef.current] ?? [];

    /** Git status arrived: a file the agent edited that git no longer lists as
     *  changed (committed/reverted) has nothing left to review — drop its dot. */
    const pruneUnviewedWith = useCallback((status: GitStatusResponse) => {
        setUnviewedByRoot((prev) =>
            pruneUnviewed(prev, activeRootRef.current, status.isRepo, status.entries, (root, rel) => `${root}/${rel}`),
        );
    }, []);

    // Mirror the working root the same way: save/revert/reload must read/write the
    // directory the work area is actually showing (a worktree when the active chat
    // is isolated), not the stale managed root a turn may have left behind.
    const workingRootRef = useRef<string | null>(null);
    useEffect(() => {
        workingRootRef.current = workingRoot;
    }, [workingRoot]);

    // Own the terminal — the xterm instance AND its PTY — for the life of the
    // open project: created on mount/project-open, torn down and recreated only
    // when the open project actually changes, never as a side effect of
    // <CodeSection> mounting/unmounting (a top-level section switch). The xterm
    // opens inside an off-screen holder with a REAL size (position:fixed off to
    // the left, not display:none — xterm must be able to measure), and PTY output
    // writes straight into it whether or not any view is showing it. See the
    // header comment for why this replaced the buffer-and-replay design.
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        let disposed = false;
        let unlistenOutput: (() => void) | undefined;
        let unlistenExit: (() => void) | undefined;
        let themeObserver: MutationObserver | undefined;
        // Debounce timer for the interactive-terminal file-tree refresh (see below).
        // Hoisted to effect scope so cleanup can cancel a pending refresh.
        let outputTimer: ReturnType<typeof setTimeout> | undefined;

        void (async () => {
            const [{ Terminal: Xterm }, { FitAddon }] = await Promise.all([
                import('@xterm/xterm'),
                import('@xterm/addon-fit'),
            ]);
            if (disposed) return;

            const holder = document.createElement('div');
            holder.style.cssText =
                // 🔴 PARKED INSIDE THE VIEWPORT, NOT OFF-SCREEN — and it has to be. This used to
                // be `left:-10000px`, which is entirely outside the viewport, so xterm's
                // RenderService IntersectionObserver reported "not intersecting" and set
                // `_isPaused`. A paused renderer does not paint: every write only sets
                // `_needsFullRefresh`, and the un-pause recovery is a SINGLE `refreshRows` after
                // which `_needsFullRefresh` is cleared unconditionally — so if that one refresh
                // lands while the CLI is inside a DEC-2026 synchronized-output frame, it is
                // swallowed and never retried. A CLI that then only touches a cell or two per
                // frame (OpenCode's spinner) never triggers a full repaint again, and the
                // terminal stays frozen on the last thing painted BEFORE it was parked: the
                // `chatoss: launching …` banner, forever, while its buffer holds the real TUI.
                // Opacity and z-index do not affect IntersectionObserver (v1 is purely
                // geometric), so this is invisible to the user and visible to the observer.
                'position:fixed;left:0;top:0;opacity:0;z-index:-1;overflow:hidden;pointer-events:none;width:800px;height:480px;';
            const mount = document.createElement('div');
            mount.style.cssText = 'width:100%;height:100%;';
            holder.appendChild(mount);
            document.body.appendChild(holder);

            const readTheme = () =>
                document.documentElement.getAttribute('data-theme') === 'dark'
                    ? TERMINAL_DARK_THEME
                    : TERMINAL_LIGHT_THEME;
            const term = new Xterm({
                cursorBlink: true,
                fontFamily: '"SF Mono", "JetBrains Mono", "Cascadia Mono", Consolas, Menlo, monospace',
                fontSize: 13,
                theme: readTheme(),
            });
            const fit = new FitAddon();
            term.loadAddon(fit);
            term.open(mount);
            try {
                fit.fit();
            } catch {
                // not measurable yet — the attach/fit path corrects it.
            }
            // Track whether the user has submitted a command since the last refresh.
            // The interactive-terminal refresh below keys off this: PTY output settling
            // alone would also fire while the user is just typing (each keystroke echoes
            // back), so we only re-list when a command was actually submitted (Enter) AND
            // its output has settled (prompt redrawn) — avoiding churn during plain
            // typing where nothing on disk could have changed.
            let commandInFlight = false;
            term.onData((data) => {
                if (terminalIdRef.current) void ptyWrite(terminalIdRef.current, data);
                // Enter (\r) submits a command line in every shell — arm the refresh.
                if (data.includes('\r')) commandInFlight = true;
            });
            // The xterm now outlives any single view, so follow live theme changes
            // (the old per-mount instance re-read the theme on every mount instead).
            themeObserver = new MutationObserver(() => {
                term.options.theme = readTheme();
            });
            themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
            terminalDomRef.current = { holder, mount, term, fit };

            const { listen } = await import('@tauri-apps/api/event');
            if (disposed) return;

            let id: string;
            try {
                // Bounded: a spawn that never lands surfaces as a visible error
                // in the terminal pane instead of a pane that never opens (and
                // a spawn that lands late is killed, not leaked — see the helper).
                const spawned = await spawnPtyBounded({
                    cwd: projectRoot,
                    cols: term.cols,
                    rows: term.rows,
                    label: 'Terminal',
                });
                if (spawned === ABORTED || spawned === TIMED_OUT) {
                    term.write(
                        `\r\n\x1b[31mFailed to start shell: the terminal bridge did not respond (timed out after ${Math.round(PTY_SPAWN_TIMEOUT_MS / 1000)}s). Quitting and reopening ChatOSS usually clears it.\x1b[0m\r\n`,
                    );
                    setTerminalReady(true);
                    return;
                }
                id = spawned;
            } catch (err) {
                term.write(`\r\n\x1b[31mFailed to start shell: ${String(err)}\x1b[0m\r\n`);
                setTerminalReady(true);
                return;
            }
            if (disposed) {
                void ptyKill(id, 'terminal disposed before ready');
                return;
            }

            // The user's INTERACTIVE terminal isn't tied to the agent's tool loop, so
            // a command the user types (rm, mkdir, touch, git clean…) changes the disk
            // WITHOUT dispatching chatoss:files-changed — and the file tree never
            // re-listed, so a deleted folder lingered until the project was reopened
            // (the "delete .cursor and it stays in the tree" bug). We can't know when a
            // raw shell command finishes (no shell-integration markers), but PTY
            // output settles once the prompt redraws: bytes stream while a command
            // runs, then go quiet. Debounce on that quiet gap — when no new chunk has
            // arrived for a beat AND a command was submitted (Enter), assume it just
            // finished and nudge the tree (and the branch picker) to re-read, exactly
            // like the agent's run_command does. Cheap and self-correcting: a re-list
            // that changed nothing is a no-op.
            //
            // Card 5: the write carries a callback so the session's stats can report
            // pending write-acks (the postmortem's wedged-bridge signal), and the
            // render telemetry is reported up to Rust (throttled) so
            // terminal_session_stats / diagnose_terminal cover this terminal too.
            let pendingWriteAcks = 0;
            let lastStatsReportAt = 0;
            const onOutput = (event: { payload: string }) => {
                pendingWriteAcks += 1;
                term.write(base64ToBytes(event.payload), () => {
                    pendingWriteAcks = Math.max(0, pendingWriteAcks - 1);
                });
                const now = Date.now();
                if (now - lastStatsReportAt >= 2_000) {
                    lastStatsReportAt = now;
                    let painted = -1;
                    let buffer = -1;
                    try {
                        const sample = readPaintSample(term, mount);
                        if (sample) {
                            painted = sample.painted.length;
                            buffer = sample.buffer.length;
                        }
                    } catch {
                        /* best effort — the stats report must never break the feed */
                    }
                    void terminalReportStats(id, {
                        paintedRows: painted,
                        bufferRows: buffer,
                        pendingWriteAcks,
                    }).catch(() => {
                        /* a report racing the session's exit is dropped by Rust */
                    });
                }
                if (!commandInFlight) return;
                if (outputTimer) clearTimeout(outputTimer);
                outputTimer = setTimeout(() => {
                    outputTimer = undefined;
                    commandInFlight = false;
                    window.dispatchEvent(new Event('chatoss:files-changed'));
                    window.dispatchEvent(new Event('chatoss:git-refresh'));
                }, 600);
            };

            unlistenOutput = await listen<string>(`pty://output/${id}`, onOutput);
            unlistenExit = await listen(`pty://exit/${id}`, () => {
                term.write('\r\n\x1b[90m[process exited]\x1b[0m\r\n');
                if (terminalIdRef.current === id) terminalIdRef.current = null;
            });
            if (disposed) {
                unlistenOutput?.();
                unlistenExit?.();
                void ptyKill(id);
                return;
            }

            terminalIdRef.current = id;
            // Only mark ready once the PTY + listeners exist — the Terminal view attaches
            // on this flag and must not park an empty xterm while spawn/listen are still
            // in flight (a common cause of a permanently blank terminal pane).
            setTerminalReady(true);
        })();

        return () => {
            disposed = true;
            unlistenOutput?.();
            unlistenExit?.();
            if (outputTimer) clearTimeout(outputTimer);
            themeObserver?.disconnect();
            if (terminalIdRef.current) void ptyKill(terminalIdRef.current, 'terminal closed');
            terminalIdRef.current = null;
            const dom = terminalDomRef.current;
            terminalDomRef.current = null;
            dom?.term.dispose();
            // The mount may currently live inside a view's host — remove both.
            dom?.mount.remove();
            dom?.holder.remove();
            setTerminalReady(false);
        };
        // Re-root ONLY when the open project changes. This effect deliberately
        // lives at the session root (never unmounted by <CodeSection>), so a
        // section switch away from Code and back never runs this cleanup.
    }, [projectRoot]);

    // The agent's HIDDEN terminal — a standalone PTY (no xterm, never rendered)
    // in the project root, dedicated to the agent's run_command / tsc verify
    // echo. Routing that echo to its own shell (instead of the user's visible
    // terminal) stops the agent's command/output escape sequences from
    // interleaving with the user's interactive prompt, which made the visible
    // terminal "look all funny and not formatted right." It's a real PTY only
    // because Rust's emit_to_terminal writes `pty://output/<id>` chunks and the
    // session needs to exist to receive them; nothing on screen reads them.
    // Re-rooted on project switch (its cwd must match the open project) and
    // torn down on unmount, mirroring the user terminal's lifecycle.
    useEffect(() => {
        if (!hasDesktopBridge()) return;
        let disposed = false;
        void (async () => {
            // Bounded: this hidden shell only carries run_command ECHO, so a
            // wedged spawn just quietly degrades the echo (the turn still runs —
            // agentExec doesn't need this PTY); it must never park the effect.
            try {
                const spawned = await spawnPtyBounded({ cwd: projectRoot, cols: 80, rows: 24, label: 'Agent commands' });
                if (spawned === ABORTED || spawned === TIMED_OUT) return;
                if (disposed) {
                    void ptyKill(spawned);
                    return;
                }
                agentPtyIdRef.current = spawned;
            } catch {
                // The echo shell is best-effort — never break the session for it.
            }
        })();
        return () => {
            disposed = true;
            if (agentPtyIdRef.current) void ptyKill(agentPtyIdRef.current);
            agentPtyIdRef.current = null;
        };
    }, [projectRoot]);

    const fitTerminal = useCallback(() => {
        const dom = terminalDomRef.current;
        // Only fit while a view is actually hosting the terminal, at a sane size —
        // parked (holder) or mid-animation squeezes must not reflow the shell.
        if (!dom || dom.mount.parentElement === dom.holder) return;
        const rect = dom.mount.getBoundingClientRect();
        if (rect.width < 80 || rect.height < 60) return;
        try {
            dom.fit.fit();
            // Reparenting the mount (section switch / tab change) can leave xterm's
            // canvas stale until an explicit refresh — without this the pane looks blank.
            dom.term.refresh(0, dom.term.rows - 1);
        } catch {
            return;
        }
        if (terminalIdRef.current) void ptyResize(terminalIdRef.current, dom.term.cols, dom.term.rows);
    }, []);

    const attachTerminal = useCallback(
        (host: HTMLElement) => {
            const dom = terminalDomRef.current;
            if (!dom) return () => {};
            if (dom.mount.parentElement !== host) {
                host.appendChild(dom.mount);
            }
            // rAF AND a timer: a webview that has stopped running animation frames
            // must still get the fit (and therefore the PTY resize).
            requestAnimationFrame(() => fitTerminal());
            const settle = setTimeout(() => fitTerminal(), 50);
            // 🔴 The same paint watchdog Launch's cards have (lib/terminalPaint.ts).
            // This terminal can freeze on a stale frame for exactly the same
            // reason — it is the path `chatoss launch opencode` was reported blank
            // in — and unlike a Launch card it has no other way back: a full-screen
            // TUI that only touches a cell or two per frame never triggers a repaint
            // broad enough to fix itself. The ladder stops at `ungate`; a REBUILD is
            // deliberately not offered here, because this is the user's own
            // interactive shell and its scrollback is not reconstructible.
            let watch: PaintWatchState = freshPaintWatch();
            const frames = makeFrameLiveness();
            const timer = setInterval(() => {
                if (typeof document !== 'undefined' && document.hidden) return;
                // 🔴 Nothing has painted because nothing CAN paint — see
                // makeFrameLiveness. Judging the rows here rebuilds healthy
                // terminals for as long as the window sits in the background.
                if (!frames.alive()) {
                    watch = freshPaintWatch();
                    return;
                }
                const sample = readPaintSample(dom.term, dom.mount);
                if (!sample) return;
                const decision = advancePaintWatch(watch, sample);
                watch = decision.state;
                if (!decision.repair) return;
                if (decision.repair === 'ungate') ungateRenderer(dom.term);
                try {
                    dom.term.refresh(0, dom.term.rows - 1);
                } catch {
                    /* nothing to do but let the next tick escalate */
                }
            }, 1_000);
            return () => {
                clearTimeout(settle);
                clearInterval(timer);
                // Park the mount back in the holder — never dispose; the shell (and
                // the on-screen state) lives on for the next attach.
                if (terminalDomRef.current === dom && dom.mount.parentElement === host) {
                    dom.holder.appendChild(dom.mount);
                }
            };
        },
        [fitTerminal],
    );

    const focusTerminal = useCallback(() => {
        terminalDomRef.current?.term.focus();
    }, []);

    useEffect(() => {
        try {
            if (projectRoot) localStorage.setItem(keys.openProjectKey, projectRoot);
            else localStorage.removeItem(keys.openProjectKey);
        } catch {
            // non-essential — ignore quota/permission failures.
        }
        // Keep the Rust file-access root in sync with the directory the work area
        // is actually showing — workingRoot (a worktree when the active chat is
        // isolated, else the main project). read_file/write_file are confined to
        // this root, so it must be set before the agent or editor touches disk.
        // Fires on mount (restored project) and on every open/close/isolation
        // toggle. Best-effort: a failure (e.g. a deleted folder) just leaves file
        // access locked down. Once the root is set, signal the branch picker to
        // re-read — git commands run against this Rust-managed root, so the picker
        // must query AFTER it changes (avoids reading the previous project's branch).
        const root = workingRoot ?? projectRoot;
        void setDesktopProjectRoot(root)
            .catch(() => {})
            .finally(() => window.dispatchEvent(new Event('chatoss:git-refresh')));
    }, [projectRoot, workingRoot]);

    const refreshGitBranch = useCallback(async () => {
        if (!projectRoot || !hasDesktopBridge()) {
            setGitBranch(null);
            return;
        }
        try {
            // Explicit root = the same value the Rust-managed root holds
            // (workingRoot ?? projectRoot), so the gitCache key is correct
            // per window and the call is single-flight + capped.
            const info = await cachedGitListBranches(workingRoot ?? projectRoot);
            setGitBranch(info.current ?? null);
        } catch {
            setGitBranch(null);
        }
    }, [projectRoot, workingRoot]);

    useEffect(() => {
        // Seed from gitCache's last-good entry so the branch survives the
        // TTL-gap refetch without blanking (the "…" flash in the branch pill);
        // the fresh refresh below corrects it within one git round trip.
        setGitBranch(peekCachedBranches(workingRoot ?? projectRoot)?.current ?? null);
        void refreshGitBranch();
    }, [refreshGitBranch, projectRoot, workingRoot]);

    useEffect(() => {
        const onGitRefresh = () => void refreshGitBranch();
        window.addEventListener('chatoss:git-refresh', onGitRefresh);
        window.addEventListener('focus', onGitRefresh);
        return () => {
            window.removeEventListener('chatoss:git-refresh', onGitRefresh);
            window.removeEventListener('focus', onGitRefresh);
        };
    }, [refreshGitBranch]);

    useEffect(() => {
        try {
            localStorage.setItem(keys.recentKey, JSON.stringify(recentProjects));
        } catch {
            // non-essential — ignore.
        }
    }, [recentProjects]);

    // Switching the working root (e.g. toggling a chat's worktree on/off, or
    // selecting a different isolated chat) means the previously open file lived in
    // a DIFFERENT tree — its absolute path won't resolve under the new root, so
    // the editor must not show a stale buffer from the other checkout.
    //
    // IDE view: the open TABS are stashed per root instead of dropped, so
    // switching chats between two worktrees and back restores each root's tab
    // set (the agent may still be editing files in the other one).
    useEffect(() => {
        const rootKey = workingRoot ?? projectRoot ?? '';
        setOpenTabs((tabs) => {
            tabsByRootRef.current[lastTabsRootRef.current] = { tabs, active: activeTabPathRef.current };
            const restored = tabsByRootRef.current[rootKey] ?? { tabs: [], active: null };
            return restored.tabs;
        });
        setActiveTabPath(tabsByRootRef.current[rootKey]?.active ?? null);
        lastTabsRootRef.current = rootKey;
        agentChangesRef.current = {};
        agentAfterByPathRef.current = {};
        setAgentChanges({});
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [workingRoot, projectRoot]);

    const openProject = useCallback((path: string) => {
        setProjectRoot(path);
        setOpenTabs([]);
        setActiveTabPath(null);
        setRecentProjects((prev) => [path, ...prev.filter((p) => p !== path)].slice(0, MAX_RECENT));
    }, []);

    const closeProject = useCallback(() => {
        setProjectRoot(null);
        setOpenTabs([]);
        setActiveTabPath(null);
    }, []);

    const removeRecentProject = useCallback((path: string) => {
        setRecentProjects((prev) => prev.filter((p) => p !== path));
    }, []);

    // An open-or-activated tab counts as "viewed": the agent-unviewed dot is done.
    const markViewed = useCallback((path: string) => {
        setUnviewedByRoot((prev) => clearUnviewed(prev, activeRootRef.current, path));
    }, []);

    const presentFile = useCallback(
        (path: string, content: string) => {
            setOpenTabs((prev) => {
                const existing = prev.find((entry) => entry.path === path);
                // Re-presenting a file that is already open keeps its buffer and
                // undo history — the user may have unsaved edits; the caller read
                // the file only to bring the tab to the front. A CLEAN tab adopts
                // the fresh read though: the agent (or a terminal command) may have
                // changed the file since it was opened, and showing the stale text
                // is how an edit silently disappears from the editor.
                if (existing) {
                    if (existing.unsaved || content === existing.disk) return prev;
                    return prev.map((entry) => (entry.path === path ? diskChanged(entry, content) : entry));
                }
                return upsertTab(prev, makeTab(path, content));
            });
            setActiveTabPath(path);
            markViewed(path);
            setTab('editor');
            // Signal an active present so the drawer-reveal effect re-fires even when
            // the path is unchanged (re-opening the already-open file). See the
            // filePresentedSeq state comment for the full rationale.
            setFilePresentedSeq((n) => n + 1);
        },
        [markViewed],
    );

    const openFilePath = useCallback(
        async (path: string) => {
            const root = workingRootRef.current;
            const content = root ? await readFileInProject(root, path) : await readFile(path);
            presentFile(path, content);
        },
        [presentFile],
    );

    /** Activate an open tab (a tab-strip click). Counts as viewing. */
    const activateTab = useCallback(
        (path: string) => {
            setActiveTabPath(path);
            markViewed(path);
            setTab('editor');
        },
        [markViewed],
    );

    /** Close a tab. The caller confirms first when the tab is unsaved. Closing a
     *  BACKGROUND tab must not steal the front tab — only closing the active one
     *  picks a neighbor. */
    const closeTab = useCallback((path: string) => {
        if (path === activeTabPathRef.current) {
            setActiveTabPath(neighborTabPath(openTabsRef.current, path));
        }
        setOpenTabs((prev) => closeTabIn(prev, path));
    }, []);

    const closeOtherTabs = useCallback((path: string) => {
        const remaining = closeOtherTabsIn(openTabsRef.current, path);
        setActiveTabPath(activeAfterBulkClose(remaining, activeTabPathRef.current, path));
        setOpenTabs(remaining);
    }, []);

    const closeSavedTabs = useCallback(() => {
        const remaining = closeSavedTabsIn(openTabsRef.current);
        setActiveTabPath(activeAfterBulkClose(remaining, activeTabPathRef.current));
        setOpenTabs(remaining);
    }, []);

    /** Close every tab ("close all"). */
    const closeAllTabs = useCallback(() => {
        setOpenTabs([]);
        setActiveTabPath(null);
    }, []);

    const patchTab = useCallback((path: string, patch: (tab: EditorTab) => EditorTab) => {
        setOpenTabs((prev) => prev.map((entry) => (entry.path === path ? patch(entry) : entry)));
    }, []);

    const setFileContent = useCallback(
        (content: string) => {
            const active = activeTabPathRef.current;
            if (active) patchTab(active, (tab) => withContent(tab, content));
        },
        [patchTab],
    );

    /** Content setter bound to one tab (the IDE's editor edits a path, not "the active"). */
    const setTabContent = useCallback(
        (path: string, content: string) => {
            dismissAgentChange(path);
            patchTab(path, (tab) => withContent(tab, content));
        },
        [patchTab, dismissAgentChange],
    );

    const writeTab = async (tab: EditorTab, content: string) => {
        const root = workingRootRef.current;
        await (root ? writeFileInProject(root, tab.path, content) : writeFile(tab.path, content));
    };

    const saveFile = useCallback(async () => {
        const active = activeTabPathRef.current;
        const tab = active ? openTabsRef.current.find((entry) => entry.path === active) : undefined;
        if (!tab) return;
        await writeTab(tab, tab.content);
        patchTab(tab.path, savedTab);
    }, [patchTab]);

    /** Save one tab by path (auto-save on blur saves the active one). No-op when clean. */
    const saveTab = useCallback(
        async (path: string) => {
            const tab = openTabsRef.current.find((entry) => entry.path === path);
            if (!tab || !tab.unsaved) return;
            await writeTab(tab, tab.content);
            patchTab(tab.path, savedTab);
        },
        [patchTab],
    );

    const revertFile = useCallback(async () => {
        const active = activeTabPathRef.current;
        const tab = active ? openTabsRef.current.find((entry) => entry.path === active) : undefined;
        if (!tab) return;
        await writeTab(tab, tab.baseline);
        patchTab(tab.path, revertedTab);
    }, [patchTab]);

    /** "Use the disk version" from the changed-on-disk banner (discards the typed edits). */
    const takeDiskVersionOf = useCallback(
        (path: string) => patchTab(path, takeDiskVersion),
        [patchTab],
    );

    const reloadOpenFile = useCallback(async () => {
        const active = activeTabPathRef.current;
        if (!active) return;
        const root = workingRootRef.current;
        try {
            const content = root ? await readFileInProject(root, active) : await readFile(active);
            patchTab(active, (tab) => diskChanged(tab, content));
        } catch {
            // file may have been deleted/renamed by the agent — leave the buffer.
        }
    }, [patchTab]);

    /** Read one file under the working root (best-effort; null when it is gone). */
    const readTabFromDisk = useCallback(async (path: string): Promise<string | null> => {
        const root = workingRootRef.current;
        try {
            return root ? await readFileInProject(root, path) : await readFile(path);
        } catch {
            return null;
        }
    }, []);

    /** Per-edit Monaco decorations. Kept separate from noteAgentEdits: opening a
     *  tab is once-per-file, but a second edit to that file still needs new ranges. */
    const noteAgentChanges = useCallback(
        (
            edits: { path: string; before: string; content: string | null }[],
            context?: AgentEditContext,
        ) => {
            // 🎯 Another chat's edit owns nothing here — no decorations either (see
            // noteAgentEdits for the full rationale).
            if (context?.shown === false) return;
            if (!agentEditsOpenTabs(layoutModeRef.current) || edits.length === 0) return;
            const next = { ...agentChangesRef.current };
            const seenAfter = { ...agentAfterByPathRef.current };
            for (const edit of edits) {
                if (edit.content === null) {
                    delete next[edit.path];
                    delete seenAfter[edit.path];
                    continue;
                }
                const previousAfter = seenAfter[edit.path];
                if (previousAfter === edit.content) continue;
                seenAfter[edit.path] = edit.content;
                const before = previousAfter ?? edit.before;
                if (before === edit.content) {
                    delete next[edit.path];
                    continue;
                }
                const tab = openTabsRef.current.find((entry) => entry.path === edit.path);
                const ranges = agentChangeRanges(before, edit.content);
                if (ranges.length === 0) {
                    delete next[edit.path];
                    continue;
                }
                agentChangeSeqRef.current += 1;
                const narrative = agentChangeNarrative(ranges, before, edit.content, context?.request);
                next[edit.path] = {
                    path: edit.path,
                    after: edit.content,
                    ranges,
                    summary: narrative.summary,
                    intent: narrative.intent,
                    seq: agentChangeSeqRef.current,
                    autoReveal: followRef.current === 'on' && !tab?.unsaved && !tab?.changedOnDisk,
                };
            }
            agentAfterByPathRef.current = seenAfter;
            agentChangesRef.current = next;
            setAgentChanges(next);
        },
        [],
    );

    /**
     * The agent changed these files (absolute paths) — the IDE's one entry point
     * for "what just happened". Marks them unviewed, opens a tab for each (so the
     * strip shows what the agent is touching, read from disk) and, while follow
     * is on, brings the newest one to the front. A tab with unsaved edits is never
     * reloaded over the user's text: it gets `changedOnDisk` and the banner.
     *
     * 🔴 Only for the chat the editor column is SHOWING — `context.shown === false`
     * is a background chat's edit and dies at the top (see the block comment there).
     */
    const noteAgentEdits = useCallback(
        async (edits: { path: string; content: string | null }[], context?: AgentEditContext) => {
            if (edits.length === 0) return;
            // 🎯 THE EDITOR COLUMN BELONGS TO ONE CHAT (v1.32.14). This session is
            // shared by EVERY code chat — the one on screen, every background chat and
            // their sub-agents all run through one engine — so an un-gated call opened
            // ANOTHER chat's files as tabs in the strip the user was reading, and with
            // Follow on it pulled the editor away mid-edit. `shown === false` means the
            // edit came from a chat this column is not showing: it lands on disk and
            // nowhere else — no tab, no Follow, no unviewed dot, no toast. (The caller
            // decides; see ideModel.agentEditOwnsEditor.)
            if (context?.shown === false) return;
            const root = activeRootRef.current;
            const paths = edits.map((edit) => edit.path);
            setUnviewedByRoot((prev) => markUnviewed(prev, root, paths));
            // 🔴 TABS ARE AN IDE-VIEW FEATURE. Agent view is chat-first and must stay
            // exactly as it always was: an agent edit there only refreshes the file the
            // user already has open (useChat's reflectEdits -> reloadOpenFile). Opening
            // tabs here would also make the drawer-reveal effect fire, popping the
            // editor open on every edit while the agent works.
            if (!agentEditsOpenTabs(layoutModeRef.current)) {
                setAgentEditCount(edits.length);
                setAgentEditSeq((n) => n + 1);
                return;
            }
            // Track what actually landed in the strip: a read that failed (deleted,
            // binary, outside the root) must not leave the editor pointing at nothing.
            const opened: string[] = [];
            for (const edit of edits) {
                const existing = openTabsRef.current.find((entry) => entry.path === edit.path);
                const onDisk = edit.content ?? (await readTabFromDisk(edit.path));
                if (onDisk === null) continue;
                opened.push(edit.path);
                if (existing) {
                    patchTab(edit.path, (tab) => diskChanged(tab, onDisk));
                } else {
                    setOpenTabs((prev) => upsertTab(prev, makeTab(edit.path, onDisk)));
                }
            }
            const newest = opened[opened.length - 1];
            if (followRef.current === 'on' && newest) {
                setActiveTabPath(newest);
                // Following the agent IS viewing: its dot clears when we land on it.
                setUnviewedByRoot((prev) => clearUnviewed(prev, root, newest));
            }
            setAgentEditCount(opened.length || edits.length);
            setAgentEditSeq((n) => n + 1);
        },
        [patchTab, readTabFromDisk],
    );

    const setFollow = useCallback((mode: FollowMode) => setFollowModeState(mode), []);

    /** A manual tab click pauses follow for the rest of the run; it re-arms at the end. */
    const noteManualTabClick = useCallback(() => {
        setFollowModeState((prev) => nextFollowOnTabClick(prev, isRunningRef.current));
    }, []);

    /** CodeSection reports the engine's run state so follow can tell a run from idle. */
    const noteRunState = useCallback((running: boolean) => {
        const was = isRunningRef.current;
        isRunningRef.current = running;
        if (was && !running) setFollowModeState((prev) => nextFollowOnRunEnd(prev));
    }, []);

    useEffect(() => {
        saveFullScreen(keys.fullScreenKey, isFullScreen);
    }, [isFullScreen]);

    // Toggle the work area into/out of full-screen. Entering hides the chat and
    // left sidebar; exiting restores the sidebar collapse state from before.
    const toggleFullScreen = useCallback(() => {
        setIsFullScreen((prev) => {
            const next = !prev;
            const event = new CustomEvent<boolean>('chatoss:code-fullscreen-change', { detail: next });
            window.dispatchEvent(event);
            return next;
        });
    }, []);

    const exitFullScreen = useCallback(() => {
        setIsFullScreen(false);
        const event = new CustomEvent<boolean>('chatoss:code-fullscreen-change', { detail: false });
        window.dispatchEvent(event);
    }, []);

    return {
        projectRoot,
        workingRoot,
        setWorkingRoot,
        gitBranch,
        recentProjects,
        openTabs,
        activeTabPath,
        openFile,
        filePresentedSeq,
        tab,
        terminalIdRef,
        agentPtyIdRef,
        terminalReady,
        attachTerminal,
        fitTerminal,
        focusTerminal,
        openProject,
        closeProject,
        removeRecentProject,
        presentFile,
        openFilePath,
        activateTab,
        closeTab,
        closeOtherTabs,
        closeSavedTabs,
        closeAllTabs,
        setFileContent,
        setTabContent,
        saveFile,
        saveTab,
        revertFile,
        takeDiskVersionOf,
        reloadOpenFile,
        noteAgentEdits,
        noteAgentChanges,
        agentChanges,
        dismissAgentChange,
        agentEditSeq,
        agentEditCount,
        unviewed,
        unviewedByRoot,
        pruneUnviewedWith,
        followMode,
        setFollow,
        noteManualTabClick,
        noteRunState,
        layoutMode,
        setLayoutMode,
        setTab,
        rightSidebarOpen,
        setRightSidebarOpen,
        isFullScreen,
        toggleFullScreen,
        exitFullScreen,
    };
}
