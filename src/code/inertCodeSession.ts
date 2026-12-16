// 🔴 THE INERT CODE SESSION — what a NON-CODING surface passes the shared engine
// in place of a real project session.
//
// The engine unification puts Chat, Kanban, Models and Connect on `useChat`,
// the same engine Code and Create run. That engine takes a `CodeSession` (the
// open project folder, the work-area file/tab, the live PTY, the right drawer)
// because Code genuinely has one. Connect does not: it manages MCP servers, it
// has no repo, no file tree and no terminal.
//
// 🔴 WHY A STUB RATHER THAN "just pass the app's real session". Every engine in
// this app is mounted ONCE at the app root and stays mounted — the Connect
// engine is live while the user is in Code. So a Connect engine holding the REAL
// CodeSession can reach across and mutate the Code section: the activation
// effect calls `setWorkingRoot(...)` whenever the active conversation changes,
// and a Connect chat (whose projectRoot is always null) would drive the Code
// file tree to null the moment the user clicked a different Connect chat. The
// surface's project-root gate in useChat already prevents that; this makes
// it structurally impossible instead of merely prevented, which matters because
// the gate is one `if` and the session has ~35 members.
//
// Every method here is a NO-OP and every getter reports "nothing open". That is
// not a placeholder for future work — it is the accurate description of a
// surface that has no project. Nothing in this module should ever grow a real
// implementation; a surface that needs a real session is a coding surface and
// should get `useCodeSession`.

import { createRef } from 'react';
import type { CodeSession } from './useCodeSession';

const noop = (): void => undefined;
const asyncNoop = async (): Promise<void> => undefined;

/**
 * Build a CodeSession that owns nothing and does nothing.
 *
 * 🔴 Call this ONCE per engine instance and keep the result stable (a `useMemo`
 * with an empty dep list, or a module constant). The engine mirrors it into a
 * ref every render, and the token gauge lists `code.projectRoot` /
 * `code.recentProjects` in its dependency array — handing it a fresh object each
 * render would re-run that memo forever.
 */
export const createInertCodeSession = (): CodeSession => ({
    projectRoot: null,
    gitBranch: null,
    recentProjects: [],
    workingRoot: null,
    setWorkingRoot: noop,
    openFile: null,
    filePresentedSeq: 0,
    tab: 'editor',
    terminalIdRef: createRef<string | null>() as CodeSession['terminalIdRef'],
    agentPtyIdRef: createRef<string | null>() as CodeSession['agentPtyIdRef'],
    terminalReady: false,
    // Returns the detach function the real session's contract promises, so a
    // caller that attaches and detaches is symmetric even here.
    attachTerminal: () => noop,
    fitTerminal: noop,
    focusTerminal: noop,
    openProject: noop,
    closeProject: noop,
    removeRecentProject: noop,
    openTabs: [],
    activeTabPath: null,
    activateTab: noop,
    closeTab: noop,
    closeOtherTabs: noop,
    closeSavedTabs: noop,
    closeAllTabs: noop,
    presentFile: noop,
    openFilePath: asyncNoop,
    setFileContent: noop,
    setTabContent: noop,
    saveFile: asyncNoop,
    saveTab: asyncNoop,
    revertFile: asyncNoop,
    takeDiskVersionOf: noop,
    reloadOpenFile: asyncNoop,
    noteAgentEdits: async (): Promise<void> => undefined,
    noteAgentChanges: noop,
    agentChanges: {},
    dismissAgentChange: noop,
    agentEditSeq: 0,
    agentEditCount: 0,
    unviewed: [],
    unviewedByRoot: {},
    pruneUnviewedWith: noop,
    followMode: 'off',
    setFollow: noop,
    noteManualTabClick: noop,
    noteRunState: noop,
    layoutMode: 'agent',
    setLayoutMode: noop,
    setTab: noop,
    rightSidebarOpen: false,
    setRightSidebarOpen: noop,
    isFullScreen: false,
    toggleFullScreen: noop,
    exitFullScreen: noop,
});

/** The shared instance. A non-coding surface has exactly one kind of "no
 *  project", so there is nothing to vary between surfaces — and one frozen
 *  object keeps every engine's memo dependencies stable by construction. */
export const INERT_CODE_SESSION: CodeSession = createInertCodeSession();
