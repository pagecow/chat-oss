// The OS capability bridge — builds the window.chatoss.* object injected into
// each .aip app's sandboxed iframe. This is the seam between vanilla app code
// and the OS.
//
// Each method routes to the corresponding lib module and enforces the approval
// rule: built-in pass-through, external → prompt using the app's manifest
// justifications. The surface is small, versioned (chatoss.v1), and documented
// in docs/architecture.md §6.
//
// buildAppBridge(manifest) returns the object to inject as window.chatoss.
// It is scoped to ONE app's manifest + grants — an app can only access what
// its manifest declared.

import type { AppManifest, DataStoreRequest, ToolsStoreRequest, AppCapability } from './appManifest';
import { isBuiltInManifest, hasCapability, apiRequestAllows, apiRequestFor } from './appManifest';
import {
    isCapabilityEnabled,
    requestApproval,
    hasAlwaysGrant,
    listPendingApprovals,
    subscribeAppPendingApprovals,
    filterApprovalsForApp,
} from './approvals';
// 🔴 Path confinement uses these, never a `startsWith(root + '/')` prefix: the
// picked root arrives as `C:\proj` from the folder dialog while the app hands
// back `C:/proj/app`, so the POSIX idiom matched nothing on Windows.
import { isPathInside, relativeUnderRoot } from './paths';
import {
    globalDataGet,
    globalDataSet,
    globalDataPublish,
    globalDataRequestSet,
    globalDataRequestPublish,
    subscribeGlobalData,
} from './globalDataStore';
import {
    registerTool,
    requestRegisterTool,
    getGlobalTools,
    registerToolExecutor,
} from './globalToolsStore';
import { scopedGet, scopedSet, scopedDelete, scopedListKeys, initScopedDataStore } from './scopedDataStore';
import { getDefaultModel, listAppChatModels, runTurn as chatRunTurn } from './chatApi';
import { webSearch as ollamaWebSearch, webFetch as ollamaWebFetch } from './ollama';
import { isWebSearchAvailable } from './webTools';
import {
    requestTerminalSession,
    execCommand as terminalExec,
    spawnTerminalSession,
    spawnCodingAgentSession,
    listTerminalSessions,
    attachTerminalSession,
    reattachTerminalSession,
    killTerminalSession,
    type AppTerminalSession,
    type ScreenSnapshot,
    type TerminalState,
} from './terminalApi';
import {
    openFileDialog,
    saveFileDialog,
    readFile as fileRead,
    readFileBinary as fileReadBinary,
    writeFile as fileWrite,
    pickFolder,
    listDir as fileListDir,
    searchFiles as fileSearch,
    watchPath,
    type DirEntry,
    type WatchEvent,
    type AppSearchOptions,
    type AppSearchResult,
} from './fileApi';
import { generateDocument, base64ToBytes } from './documentApi';
import { savePickedRoots, loadPickedRoots, hasDesktopBridge } from './desktop';
import { appDbOpen, appDbExec, appDbQuery, appDbClose, type AppDbRow } from './appDbApi';
import { boardToolDefs, type BoardToolDef } from './boardToolDefs';
import {
    openWebview,
    closeWebview,
    embedWebview,
    setEmbeddedBounds,
    navigateEmbedded,
    embeddedHistory,
    onEmbeddedEvent,
    type EmbeddedWebviewEvent,
} from './webviewApi';
import { sendNotification } from './notificationsApi';
import { readClipboardText, writeClipboardText } from './clipboardApi';
import { hostHttpRequest } from './hostHttpApi';
import { registerShortcut, unregisterShortcut } from './shortcutsApi';
import { openExternalUrl } from './openExternalApi';
import { packageAndInstallApp, appFolderFromPath } from './appPackage';
import { launchPreview, reloadPreview, closePreview } from './previewStore';
import { proposeTaskChip } from './taskChipsStore';
import { spawnProcessSession, type ProcessSession } from './processApi';
import { secretsSet, secretsGet, secretsDelete, secretsList } from './secretsApi';
import { headlessMcpAllowed } from './mcpGuard';
import {
    mcpHttpRequest,
    mcpStdioStart,
    mcpStdioRequest,
    mcpStdioNotify,
    mcpStdioStop,
} from './mcpApi';
import {
    listBoards,
    getBoard,
    createBoard as createKanbanBoard,
    deleteBoard as deleteKanbanBoard,
    moveBoardCard,
    updateBoardCard,
    createBoardCard,
    createBoardColumn,
    deleteBoardCard,
    renameBoardColumn,
    deleteBoardColumn,
    reorderBoardColumns,
    addBoardSubtask,
    updateBoardSubtask,
    deleteBoardSubtask,
    createBoardLabel,
    renameBoardLabel,
    deleteBoardLabel,
    addBoardLabelOption,
    updateBoardLabelOption,
    deleteBoardLabelOption,
    setBoardCardLabel,
    clearBoardCardLabel,
    addBoardComment,
    updateBoardComment,
    deleteBoardComment,
    addBoardAttachment,
    removeBoardAttachment,
    type Board,
    type BoardSummary,
} from './boardsApi';
import type { ToolDefinition, ToolCall } from './ollama';
// 🔴 CROSS-AGENT DEPENDENCY (docs/drive-design.md §4): another agent is
// building this module + its Rust side in parallel against the same design
// doc, and it does not exist in this tree yet. `import type` is erased at
// build time (safe today; tsc --noEmit still resolves it for type-checking,
// so it DOES show a "Cannot find module" error until driveApi.ts lands — see
// this task's reported dependency). The VALUE-level functions are lazily
// `import()`ed per call inside the drive namespace below, exactly like
// apps.call/apps.registerApi already lazy-import './appToAppApi' — a static
// value import here would make EVERY module that imports appBridge.ts (i.e.
// nearly the whole app) fail to load the instant driveApi.ts is missing, not
// just fail typechecking. The signatures below are the CONTRACT this file
// codes against; keep driveApi.ts's actual exports in sync with them.
import type { DriveEntry } from './driveApi';

// ── Drag-and-drop file handling ──────────────────────────────────────────────
// The runtime registers drop handlers here; the app subscribes via onDrop.

export interface DroppedFile {
    name: string;
    type: string;
    size: number;
    /** Read the file's contents as text. */
    text: () => Promise<string>;
    /** Read the file's contents as an arrayBuffer. */
    arrayBuffer: () => Promise<ArrayBuffer>;
}

type DropCallback = (files: DroppedFile[]) => void;

// ── The bridge ───────────────────────────────────────────────────────────────

export interface ChatossBridge {
    v1: string;
    manifest: { get: () => AppManifest };
    data: {
        get: (key: string) => unknown;
        set: (key: string, value: unknown) => Promise<boolean>;
        /** 🔴 Publish a value EPHEMERALLY: every data.onChanged subscriber in
         *  THIS window is notified and the in-memory cache is updated (so a late
         *  subscriber can read the last value), but there is NO SQLite write and
         *  NO cross-window broadcast. Same capability rules as set().
         *
         *  This is the path for HIGH-FREQUENCY transient streams — agent tokens,
         *  progress ticks. set() persists, so streaming through it cost one
         *  Tauri invoke + one SQLite upsert + one cross-window reload broadcast
         *  PER TOKEN. Nothing published this way survives a store reload; use
         *  set() for anything that must be recoverable. */
        publish: (key: string, value: unknown) => Promise<boolean>;
        requestSet: (key: string, value: unknown) => Promise<boolean>;
        /** Subscribe to changes of one key. The subscription lives until the
         *  app closes (the runtime tears the session down). */
        onChanged: (key: string, callback: (value: unknown) => void) => void;
    };
    scopedData: {
        get: (key: string) => unknown;
        set: (key: string, value: unknown) => Promise<void>;
        delete: (key: string) => Promise<void>;
        /** List the keys currently stored for this app's scope (bare keys,
         *  without the appId:: namespace). Enumerates the in-memory cache kept
         *  in sync with the SQLite backend — no need to track keys manually. */
        list: () => string[];
        /** Alias for list() (some APIs use keys()). */
        keys: () => string[];
    };
    tools: {
        /** Register a tool globally. The handler answers calls from OTHER apps'
         *  agents while this app is open (args arrive parsed; return a string). */
        register: (def: ToolDefinition, handler?: (args: unknown) => unknown) => Promise<boolean>;
        requestRegister: (def: ToolDefinition, handler?: (args: unknown) => unknown) => Promise<boolean>;
        list: () => ToolDefinition[];
    };
    scopedTools: {
        register: (def: ToolDefinition) => void;
        list: () => ToolDefinition[];
    };
    chat: {
        /** List model choices visible to apps. No credentials or account data are exposed. */
        listModels: () => Promise<ReturnType<typeof listAppChatModels>>;
        /** Read the app-wide default used when runTurn omits `model`. */
        getDefaultModel: () => Promise<string>;
        runTurn: (options: {
            messages: unknown[];
            model?: string;
            tools?: ToolDefinition[];
            onToken?: (content: string) => void;
            onThinking?: (thinking: string) => void;
            onToolCall?: (call: ToolCall) => Promise<string>;
            /** Live tool-execution progress: fires when a tool starts and again
             *  when it finishes (done/error), so an app chat can show status like
             *  "creating worktree… running codex…". `status` is one of
             *  'start' | 'progress' | 'done' | 'error'; `message` is a short
             *  human-readable detail when available. */
            onToolProgress?: (info: { toolName: string; status: 'start' | 'progress' | 'done' | 'error'; message?: string }) => void;
            signal?: AbortSignal;
            think?: boolean;
            /** Reasoning effort level for this turn ('low' | 'medium' | 'high' |
             *  'max'). When provided, controls the model's reasoning budget the
             *  same way the Code app's own effort selector does; when omitted,
             *  the `think` boolean (or the app-wide default) applies. Consult
             *  listModels()'s per-model `effort` field to know which levels a
             *  model accepts. */
            effort?: 'low' | 'medium' | 'high' | 'max';
        }) => Promise<unknown>;
    };
    web: {
        /** Search the live web; returns [{ title, url, content }]. Requires the
         *  `webSearch` capability and an available web backend (signed-in Ollama
         *  account or a paid ChatOSS plan). */
        search: (query: string, maxResults?: number) => Promise<unknown>;
        /** Fetch one page's readable text by URL. */
        fetch: (url: string) => Promise<unknown>;
    };
    webview: {
        /** Open a real web-content window restricted (at the OS level) to the
         *  manifest's webviewAllowlist. Requires the `webview` capability. Returns
         *  the window id. Rejects if the URL's host isn't on the allowlist. */
        open: (opts: { url: string; title?: string; width?: number; height?: number }) => Promise<{ id: string }>;
        /** Close a window previously opened with open() OR a view from embed(). */
        close: (id: string) => Promise<void>;
        /** Embed a real web view INSIDE the app window at a rect (the app's own
         *  viewport CSS px). Same allowlist + OS firewall as open(). Returns the
         *  view id (pass to close()). The basis for in-app browser tabs. */
        embed: (opts: {
            url: string;
            rect: { x: number; y: number; width: number; height: number };
        }) => Promise<{ id: string }>;
        /** Move/resize an embedded view (call on scroll/resize to keep it glued
         *  to the app's container). `rect` is the app's own viewport CSS px. */
        setBounds: (opts: {
            id: string;
            rect: { x: number; y: number; width: number; height: number };
        }) => Promise<void>;
        /** Navigate an embedded view to a URL (for a URL bar / links). Rejects if
         *  the host isn't on the allowlist. */
        navigate: (opts: { id: string; url: string }) => Promise<void>;
        /** Subscribe to an embedded view's load events ({ url, loading }) — for a
         *  URL bar, spinner, and tab title. The subscription lives until the app
         *  closes (the runtime tears the session down). */
        on: (id: string, callback: (event: { url: string; loading: boolean }) => void) => void;
        /** Browser history controls for an embedded view (a browser toolbar). */
        goBack: (id: string) => Promise<void>;
        goForward: (id: string) => Promise<void>;
        reload: (id: string) => Promise<void>;
    };
    notifications: {
        /** Post an OS notification banner. Requires the `notifications` capability.
         *  The first send from an external app prompts the user (a trusted app
         *  auto-allows). Resolves true if dispatched, false if the user denied. */
        send: (opts: { title: string; body?: string }) => Promise<boolean>;
    };
    clipboard: {
        /** Read the system clipboard's text. Requires the `clipboardRead`
         *  capability (the sensitive half — it exposes whatever was last copied).
         *  Prompts on first use for external apps (a trusted app auto-allows).
         *  Resolves the text, or null if the user denied. */
        readText: () => Promise<string | null>;
        /** Write text to the system clipboard. Requires the `clipboardWrite`
         *  capability. Prompts on first use for external apps (a trusted app
         *  auto-allows). Resolves true if written, false if the user denied. */
        writeText: (text: string) => Promise<boolean>;
    };
    http: {
        /** Make an HTTP request (no CORS). Requires the `hostHttp` capability.
         *  Hosts on the app's httpAllowlist run silently; an UNDECLARED host
         *  prompts per request (scoped to the host — "Allow always" persists).
         *  The allowlist + a Rust SSRF guard are enforced natively, redirects
         *  are not followed, and Set-Cookie response headers are redacted.
         *  Rejects for a denied or internal host. Resolves { status, headers,
         *  body }. */
        request: (opts: {
            url: string;
            method?: string;
            headers?: Record<string, string>;
            body?: string;
        }) => Promise<{ status: number; headers: Record<string, string>; body: string }>;
    };
    shortcuts: {
        /** Register a system-wide keyboard shortcut (fires even when the app isn't
         *  focused). `accelerator` must be one the app declared in its manifest
         *  `shortcuts`. Requires the `globalShortcut` capability; the first
         *  registration of each accelerator prompts. Resolves true if registered,
         *  false if denied. Auto-unregistered when the app closes. */
        register: (accelerator: string, callback: () => void) => Promise<boolean>;
        /** Unregister a shortcut this app registered. */
        unregister: (accelerator: string) => Promise<void>;
    };
    openExternal: {
        /** Open a URL in the user's default browser (http/https on the app's
         *  openExternalAllowlist) or mail client (mailto:). Requires the
         *  `openExternal` capability. Enforced in Rust — file:// / bare paths and
         *  off-allowlist hosts are refused. Resolves when handed off to the OS. */
        open: (url: string) => Promise<void>;
    };
    background: {
        /** Register the SINGLE handler the runtime invokes when one of the app's
         *  declared `backgroundTasks` fires — even while the app's window is closed.
         *  Called with the fired task's id; return a promise and the runtime awaits
         *  it within the run's time budget (headless, then disposed). Requires the
         *  `background` capability. Register it once at load. */
        onTask: (callback: (taskId: string) => void | Promise<void>) => void;
        /** True inside a HEADLESS background run. The WHOLE app boots for each
         *  run (index.html top to bottom, no window), so gate load-time side
         *  effects — auto-running checks, sounds, notifications — on this. Not
         *  capability-gated (it's harmless mount info, and a visible mount just
         *  resolves false). */
        isHeadlessRun: () => boolean;
    };
    terminal: {
        requestSession: (opts: { justification: string }) => Promise<unknown>;
        exec: (command: string, opts?: { cwd?: string | null; timeoutMs?: number; signal?: AbortSignal }) => Promise<unknown>;
        /** Spawn a persistent interactive PTY session. Returns the session id
         *  (a handle object can't cross postMessage, so the proxy owns the id
         *  and calls write/resize/kill/onData/onExit by it). null when denied. */
        spawn: (
            cmd: string,
            opts?: { args?: string[]; cwd?: string | null; cols?: number; rows?: number },
        ) => Promise<string | null>;
        /** Spawn a coding-agent CLI (claude | codex) with the correct
         *  auto-approval permission flags (acceptEdits / bypassPermissions), so
         *  a sub-agent CLI never stalls in 'manual mode' waiting for an
         *  edit-approval prompt. Same session handle shape as spawn() (the
         *  proxy owns the id and re-dispatches by it). null when denied. */
        spawnCodingAgent: (
            agent: 'claude' | 'codex',
            opts?: {
                permissionMode?: 'acceptEdits' | 'bypassPermissions' | 'default';
                model?: string;
                cwd?: string | null;
                cols?: number;
                rows?: number;
                extraArgs?: string[];
            },
        ) => Promise<string | null>;
        /** Write to a session's stdin (by id). Raw bytes, no read-boundary
         *  handling — key/paste are the TUI-safe variants. */
        write: (id: string, data: string) => Promise<void>;
        /** Send one semantic keypress (by id), delivered as an isolated read so a
         *  TUI handles it as a keystroke instead of folding it into a paste. */
        key: (id: string, name: string) => Promise<void>;
        /** Paste text as content (by id). Bracketed only when the child has
         *  DECSET ?2004 on; resolves true when it was bracketed. */
        paste: (id: string, text: string) => Promise<boolean>;
        /** The child's observed terminal modes (by id). */
        modes: (id: string) => Promise<{ bracketedPaste: boolean }>;
        /** Resize a session's PTY (by id). */
        resize: (id: string, cols: number, rows: number) => Promise<void>;
        /** Kill a session (by id) and clean up. */
        kill: (id: string) => Promise<void>;
        /** Subscribe to a session's OUTPUT chunks (by id). The callback is a
         *  hydrated invoke-back (fires for each base64-decoded chunk; the second
         *  arg is the chunk's sequence number for getOutput({ since })). */
        onData: (id: string, callback: (chunk: string, seq: number) => void) => void;
        /** Subscribe to a session's EXIT event (by id). Fires once with the exit
         *  code (null on signal/kill). */
        onExit: (id: string, callback: (code: number | null) => void) => void;
        /** Read the accumulated output so far (by id), up to ~64KB. Pass
         *  { since: seq } (a sequence number from onData) to get only what
         *  arrived after that chunk. Lets an AI agent check the current terminal
         *  state at any time. */
        getOutput: (id: string, opts?: { since?: number }) => string;
        /** The current VISIBLE screen for a session (by id) — ANSI interpreted
         *  by a headless xterm the host feeds every chunk through, so an
         *  orchestrator app reads the real screen instead of raw escape
         *  sequences. { lines, cursor, cols, rows }. */
        getScreen: (id: string) => Promise<ScreenSnapshot>;
        /** Just the cursor position for a session (by id): { x, y } (0-based). */
        getCursor: (id: string) => Promise<{ x: number; y: number }>;
        /** Is the session's foreground process waiting for input (by id)? The
         *  "is the agent's turn done" signal — observed from the PTY's
         *  foreground process group, not guessed from silence timers. */
        /** True when the PTY's foreground process group says the child is idle —
         *  the "the agent's turn is done" signal. Resolves the string
         *  'unsupported' on platforms where the foreground-process-group query
         *  is not implemented (Windows today): a caller MUST distinguish that
         *  from `false` rather than reading it as "still busy", and from `true`
         *  rather than reading it as "done". Unknown session id → false. */
        isWaitingForInput: (id: string) => Promise<boolean | 'unsupported'>;
        /** Subscribe to busy/waiting state CHANGES (by id). The callback is a
         *  hydrated invoke-back firing with { busy, foregroundProcess } on
         *  every transition the host's poller observes. */
        onStateChange: (id: string, callback: (state: TerminalState) => void) => void;
        /** 🔴 Subscribe to DEGENERATE output (by id): the session's output has
         *  collapsed into repeated-token or incoherent-gibberish loops (the same
         *  detector the chat stream uses, applied to the PTY). Fires once per
         *  episode. An orchestrator app should kill the session when this fires
         *  instead of letting it burn quota streaming garbage. */
        onDegenerateOutput: (
            id: string,
            callback: (info: { pattern: string; count: number; kind: 'repetition' | 'incoherent' }) => void,
        ) => void;
        /** The last detected degenerate episode for a session (by id), or null
         *  if none. One-shot read — does not subscribe. Reattached sessions
         *  always report null (the accumulator only runs for live spawns). */
        getDegenerateInfo: (
            id: string,
        ) => Promise<{ pattern: string; count: number; kind: 'repetition' | 'incoherent' } | null>;
        /** Answer a live multiple-choice prompt (by id): reads the current
         *  screen, detects the prompt, sends the chosen option's keys, and
         *  resolves the option label — or null when no prompt is live. */
        answerPrompt: (id: string, optionIndex: number) => Promise<string | null>;
        /** All persisted sessions this app spawned, newest first (live + from
         *  previous runs): [{ id, command, cwd, createdAt, lastActiveAt, live }]. */
        listSessions: () => Promise<unknown[]>;
        /** Metadata + the FULL persisted output history for one session
         *  ({ ..., output } — output is base64; decode with atob()). */
        attachSession: (id: string) => Promise<unknown | null>;
        /** Turn a still-running session's id back into a LIVE handle (returns the
         *  session id, same shape as spawn(); null for previous-run sessions). */
        reattachSession: (id: string) => Promise<unknown | null>;
        /** Kill the live process (if any) + delete the persisted record. */
        killSession: (id: string) => Promise<void>;
        // 🔴 LATE-APPROVAL WAKE-UP: if this app gave up awaiting a spawn's
        // approval and the user approves later, the session still runs and the
        // host publishes { approvalId, sessionId, appId, command, cwd,
        // createdAt } on the shared data key `terminal.sessionCreated`
        // (ephemeral, this window). Subscribe with data.onChanged BEFORE
        // spawning; match on approvalId (the id approvals.pending() exposes),
        // then reattachSession(sessionId). listSessions()/attachSession()/
        // reattachSession() also always list the late-created session, so
        // polling is a subscription-free fallback.
    };
    approvals: {
        /** List the CALLING app's own unanswered approval prompts — e.g. a
         *  terminal.spawn/exec call waiting on the permission modal. Read-only,
         *  no capability declaration and no prompt: pure observability, so an
         *  app can show "waiting for your approval" instead of timing out
         *  silently. Each entry: { id, appId, appName, capability, scope?,
         *  what, why, since }. Filtered to this app's appId — another app's
         *  pending prompt is never visible. */
        pending: () => Array<{
            id: string;
            appId: string;
            appName: string;
            capability: string;
            scope?: string;
            what: string;
            why: string;
            since: number;
        }>;
        /** Subscribe to this app's pending-prompt queue changes: fires when one
         *  of the app's prompts appears or resolves (unsubscribe with the
         *  returned function). */
        onPending: (cb: () => void) => () => void;
    };
    files: {
        onDrop: (callback: DropCallback) => () => void;
        openDialog: (opts?: { filters?: Array<{ name: string; extensions: string[] }>; multiple?: boolean }) => Promise<unknown>;
        saveDialog: (opts?: { filters?: Array<{ name: string; extensions: string[] }>; defaultPath?: string }) => Promise<unknown>;
        readFile: (path: string, opts?: { binary?: boolean }) => Promise<string>;
        writeFile: (path: string, contents: string | ArrayBuffer | Uint8Array | Blob) => Promise<void>;
        pickFolder: () => Promise<unknown>;
        /** List one directory level for a path inside a picked folder. Returns
         *  entries with name / isDir / size. Rejects paths outside picked roots. */
        listDir: (path: string) => Promise<DirEntry[]>;
        /** Search text files under the picked folders (native grep, confined —
         *  no shell, no approval prompt). Case-insensitive substring by default;
         *  `path` narrows to one subtree. Returns matches with context lines and
         *  a `truncated` flag when the maxResults cap was hit. */
        search: (query: string, opts?: AppSearchOptions) => Promise<AppSearchResult>;
        /** Watch a path (recursive) inside a picked folder for changes. The
         *  callback fires with debounced batches of { type, path } events.
         *  `id` is a caller-chosen handle so the proxy can stop exactly this
         *  watcher via unwatch(id). Rejects paths outside picked roots. */
        watch: (path: string, cb: (events: WatchEvent[]) => void, id: string) => void;
        /** Stop a watcher started by watch() with the same id. Idempotent. */
        unwatch: (id: string) => void;
    };
    documents: {
        /** Generate a real document file (PDF/DOCX/XLSX/PPTX/JPG/PNG) and return
         *  its bytes as base64 — no vendored library needed. The OS bundles the
         *  generators and builds the bytes in the host; the app writes them to
         *  disk via the File API (saveDialog + writeFile) or the save() helper.
         *  Requires the `documents` capability (declare-only — it touches no
         *  machine resources and no network; the bytes stay in the sandbox).
         *  `options.type` is one of: pdf, docx, xlsx, pptx, jpg, png. The
         *  `options.content` shape depends on the type (see docs). Returns
         *  { bytesB64, ext, mimeType }. */
        generate: (options: {
            type: 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'jpg' | 'png';
            content: Record<string, unknown>;
        }) => Promise<{ bytesB64: string; ext: string; mimeType: string }>;
        /** Convenience: generate a document and save it in one call. Shows the
         *  native save dialog (requires the `fileAccess` capability too), writes
         *  the bytes, and resolves the chosen path (null if cancelled/denied). */
        save: (options: {
            type: 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'jpg' | 'png';
            content: Record<string, unknown>;
            defaultPath?: string;
        }) => Promise<string | null>;
        /** Decode a base64 string (e.g. a generate() result) to a Uint8Array,
         *  ready for files.writeFile. Re-exported from lib/aip. */
        base64ToBytes: (b64: string) => Uint8Array;
    };
    boards: {
        /** List the user's Kanban boards (id + name only). Requires the `boards`
         *  capability. */
        list: () => Promise<BoardSummary[]>;
        /** Read one board in full: its columns, every card (with its column id,
         *  done flag, subtasks, labels, comments, attachments), and the board's
         *  label definitions. Requires the `boards` capability. */
        get: (id: string) => Promise<Board>;
        /** Create a new board (project), seeded with To Do / In Progress / In
         *  Review / Done columns. `name` defaults to 'Untitled project' when
         *  omitted/blank; an optional `folderId` files it under a project
         *  folder. Returns the new board's id. Requires the `boards` capability. */
        createBoard: (name?: string, folderId?: string | null) => Promise<string>;
        /** Delete a board (project) and every column/card in it. Throws when
         *  the board doesn't exist. Requires the `boards` capability. */
        /** The canonical ID-BASED Kanban tool schemas to advertise to a model,
         *  so an app never has to hand-write them (and never ships a board tool
         *  set missing `delete_column`, which is how Term Coder ended up unable
         *  to delete anything). Every name here is dispatchable by the Agent
         *  Engine service — asserted by boardToolDefs.test.ts. */
        toolDefs: () => Promise<BoardToolDef[]>;
        deleteBoard: (boardId: string) => Promise<void>;
        /** Move a card to a different column (appended to the end of the target
         *  column; `toIndex` places it at a 0-based position instead). Requires
         *  the `boards` capability. */
        moveCard: (boardId: string, cardId: string, toColumnId: string, toIndex?: number) => Promise<void>;
        /** Update a card's title, description, and/or done flag. `done` maps to
         *  the card's completion toggle (completing also moves it to the board's
         *  Done column, matching the UI). Requires the `boards` capability. */
        updateCard: (
            boardId: string,
            cardId: string,
            fields: { title?: string; description?: string; done?: boolean },
        ) => Promise<void>;
        /** Create a new card on a board, appended to the end of `columnId`.
         *  Returns the new card's id. Requires the `boards` capability. */
        createCard: (
            boardId: string,
            fields: { title: string; description?: string; columnId: string },
        ) => Promise<string>;
        /** Create a new column on a board (appended to the end). Returns the new
         *  column's id. Requires the `boards` capability. */
        createColumn: (boardId: string, fields: { name: string }) => Promise<string>;
        /** Delete a card from a board. Requires the `boards` capability. */
        deleteCard: (boardId: string, cardId: string) => Promise<void>;
        /** Rename a column on a board. Requires the `boards` capability. */
        renameColumn: (boardId: string, columnId: string, name: string) => Promise<void>;
        /** Delete a column (and every card in it) from a board. Requires the
         *  `boards` capability. */
        deleteColumn: (boardId: string, columnId: string) => Promise<void>;
        /** Reorder a board's columns. `orderedColumnIds` must list EVERY column
         *  id on the board, in the new order. Requires the `boards` capability. */
        reorderColumns: (boardId: string, orderedColumnIds: string[]) => Promise<void>;
        /** Add a checklist subtask to a card. Returns the subtask's id. */
        addSubtask: (boardId: string, cardId: string, title: string) => Promise<string>;
        /** Update a subtask's title and/or completed flag. */
        updateSubtask: (
            boardId: string,
            cardId: string,
            subtaskId: string,
            fields: { title?: string; completed?: boolean },
        ) => Promise<void>;
        /** Remove a subtask from a card. */
        deleteSubtask: (boardId: string, cardId: string, subtaskId: string) => Promise<void>;
        /** Create a board-level label (a dropdown custom field). Returns the
         *  label's id. */
        createLabel: (boardId: string, name: string) => Promise<string>;
        /** Rename a board-level label. */
        renameLabel: (boardId: string, labelId: string, name: string) => Promise<void>;
        /** Delete a board-level label and remove it from every card that used it. */
        deleteLabel: (boardId: string, labelId: string) => Promise<void>;
        /** Add a selectable option to a board label. `color` is optional (a name
         *  like "red" or a #rrggbb hex). Returns the option's id. */
        addLabelOption: (boardId: string, labelId: string, name: string, color?: string) => Promise<string>;
        /** Rename and/or recolor a label option. */
        updateLabelOption: (
            boardId: string,
            labelId: string,
            optionId: string,
            fields: { name?: string; color?: string },
        ) => Promise<void>;
        /** Delete one option from a label and clear it from any card that chose it. */
        deleteLabelOption: (boardId: string, labelId: string, optionId: string) => Promise<void>;
        /** Set a card's value for a label by choosing one of the label's options.
         *  Replaces any previous choice for that label. */
        setCardLabel: (boardId: string, cardId: string, labelId: string, optionId: string) => Promise<void>;
        /** Clear a card's chosen value for a label. */
        clearCardLabel: (boardId: string, cardId: string, labelId: string) => Promise<void>;
        /** Post a comment on a card. `author` defaults to 'agent'. Returns the
         *  comment's id. */
        addComment: (
            boardId: string,
            cardId: string,
            text: string,
            author?: 'user' | 'agent',
        ) => Promise<string>;
        /** Edit a comment's text. */
        updateComment: (boardId: string, cardId: string, commentId: string, text: string) => Promise<void>;
        /** Delete a comment from a card. */
        deleteComment: (boardId: string, cardId: string, commentId: string) => Promise<void>;
        /** Attach an image/file to a card ({ name, dataUrl }). Returns the
         *  attachment's id. */
        addAttachment: (
            boardId: string,
            cardId: string,
            attachment: { name: string; dataUrl: string },
        ) => Promise<string>;
        /** Remove an attachment from a card by id. */
        removeAttachment: (boardId: string, cardId: string, attachmentId: string) => Promise<void>;
    };
    /** The app's own private SQLite databases (capability `sqlite`).
     *
     *  🔴 TWO SHAPES, both live. **Prefer the FLAT one** — it is what every doc
     *  surface and every shipped .aip app uses:
     *
     *      await chatoss.db.exec('notes', 'CREATE TABLE …');
     *      await chatoss.db.exec('notes', 'INSERT INTO t VALUES (?, ?)', [a, b]);
     *      const rows = await chatoss.db.query('notes', 'SELECT * FROM t WHERE a = ?', [a]);
     *
     *  The HANDLE shape stays supported for apps that already use it:
     *
     *      const db = await chatoss.db.open('notes');
     *      await db.exec('INSERT INTO t VALUES (?, ?)', [a, b]);
     *
     *  (The proxy builds that handle client-side out of these same flat methods —
     *  a handle object can't cross postMessage, functions are stripped.) */
    db: {
        /** Open (or create) one of the app's own private SQLite databases by
         *  name. Requires the `sqlite` capability (declare-only — it's the app's
         *  own storage). Returns the sanitized name — the PROXY builds the
         *  handle object client-side, exactly like terminal.spawn returns a
         *  session id. Calling open() first is optional: exec/query open the
         *  database on demand. */
        open: (name: string) => Promise<string | null>;
        /** Run DDL/DML (CREATE TABLE, INSERT, UPDATE, DELETE, …) on a database
         *  by name. `params` is a JSON array bound positionally ('?'
         *  placeholders), exactly like query(). Returns the affected row count
         *  (0 from an `ON CONFLICT DO NOTHING` insert IS the dedupe signal). */
        exec: (name: string, sql: string, params?: unknown[]) => Promise<number>;
        /** Run a parameterized statement that returns rows. `params` is a JSON
         *  array bound positionally ('?' placeholders). Returns an array of row
         *  objects keyed by column name. */
        query: (name: string, sql: string, params?: unknown[]) => Promise<AppDbRow[]>;
        /** Drop the cached connection for a database opened by name. The
         *  database FILE persists — close() only releases the handle. */
        close: (name: string) => Promise<void>;
    };
    appInstall: {
        /** Package a folder the app picked into a .aip and install it into the
         *  OS (the Create app's publish loop). `folderPath` is an absolute path
         *  inside a picked folder — its CONTENTS become the app root. Requires
         *  the `appInstall` capability (a prompt-gated escalation, never
         *  auto-allowed even for trusted apps). The installed app's OWN
         *  permission disclosure still shows before it lands. Resolves
         *  { install, fileName }. */
        install: (folderPath: string) => Promise<{ install: unknown; fileName: string }>;
    };
    preview: {
        /** Mount a sandboxed live preview of an app folder the app picked, with
         *  the full bridge injected (real window.chatoss). The preview renders
         *  in a host-owned overlay over the app's section. `folderPath` is an
         *  absolute path inside a picked folder. Requires the `preview`
         *  capability (prompt-gated on first use). Resolves { id } (null when
         *  denied). */
        launch: (folderPath: string) => Promise<{ id: string } | null>;
        /** Re-read the previewed folder and re-launch the frame (after the app
         *  mutates files). */
        reload: (id: string) => Promise<void>;
        /** Close the preview overlay. */
        close: (id: string) => Promise<void>;
    };
    proposeTask: {
        /** Propose a follow-up task as a dismissible Start chip in the host UI
         *  (top-right corner). The chip is INERT until the user clicks Start —
         *  which spins off a fresh Code chat seeded with the description.
         *  Requires the `proposeTask` capability (declare-only). Resolves
         *  { id }. */
        propose: (opts: {
            title: string;
            description: string;
            projectRoot?: string;
            boardId?: string;
            worktree?: boolean;
        }) => Promise<{ id: string }>;
    };
    process: {
        /** Spawn a command with piped stdin/stdout/stderr (NO PTY — the
         *  pipe-based sibling of terminal.spawn, for MCP stdio servers and
         *  subprocess protocols). Requires the `terminal` capability (same
         *  per-prefix approval). Returns the session id (null when denied). */
        spawn: (
            cmd: string,
            opts?: { args?: string[]; cwd?: string | null; env?: Record<string, string> },
        ) => Promise<string | null>;
        /** Write raw bytes to a session's stdin (by id). */
        write: (id: string, data: string) => Promise<void>;
        /** Kill a session (by id) and clean up. */
        kill: (id: string) => Promise<void>;
        /** Subscribe to a session's STDOUT chunks (by id). The callback is a
         *  hydrated invoke-back (fires for each base64-decoded chunk). */
        onData: (id: string, callback: (chunk: string) => void) => void;
        /** Subscribe to a session's STDERR chunks (by id). */
        onStderr: (id: string, callback: (chunk: string) => void) => void;
        /** Subscribe to a session's EXIT event (by id). Fires once with the
         *  exit code (null on signal/kill). */
        onExit: (id: string, callback: (code: number | null) => void) => void;
    };
    secrets: {
        /** Store a secret under a name (per-app namespaced — only THIS app can
         *  read it back). Lives in the OS keychain, never in localStorage or
         *  SQLite. Overwrites an existing value under the same name. Requires
         *  the `secrets` capability (declare-only). */
        set: (name: string, value: string) => Promise<void>;
        /** Read a secret back. Rejects when nothing is stored under the name. */
        get: (name: string) => Promise<string>;
        /** Delete a secret (idempotent). */
        delete: (name: string) => Promise<void>;
        /** List the names this app has stored (names only — never values). */
        list: () => Promise<string[]>;
    };
    mcp: {
        /** Proxy one Streamable-HTTP JSON-RPC POST to an MCP server. Requires
         *  the `mcp` capability — the server's host prompts per request
         *  ("Allow always" persists). Resolves { status, contentType, body,
         *  sessionId }. */
        httpRequest: (opts: {
            url: string;
            body: string;
            headers?: Record<string, string>;
            timeoutMs?: number;
        }) => Promise<{ status: number; contentType: string; body: string; sessionId: string | null }>;
        /** Spawn a stdio MCP server process (piped stdin/stdout). Requires the
         *  `mcp` capability — the command's prefix prompts (like terminal).
         *  Returns the session id (null when denied). */
        stdioStart: (opts: {
            command: string;
            args?: string[];
            env?: Record<string, string>;
        }) => Promise<string | null>;
        /** Write one JSON-RPC request line and wait for the response with the
         *  same id. */
        stdioRequest: (session: string, payload: string, requestId: string, timeoutMs?: number) => Promise<string>;
        /** Write one JSON-RPC notification line (no response expected). */
        stdioNotify: (session: string, payload: string) => Promise<void>;
        /** Stop a stdio MCP server session. */
        stdioStop: (session: string) => Promise<void>;
    };
    apps: {
        /** Register one of this app's EXPORTED API handlers (the manifest's
         *  apiExports declares the names; this registers the implementation).
         *  The host validates the name against the manifest. Other apps call
         *  it via apps.call — even when this app is closed (the host boots it
         *  headless). */
        registerApi: (name: string, handler: (args: unknown) => unknown | Promise<unknown>) => Promise<void>;
        /** Call another app's exported API. The calling app's manifest
         *  apiRequests must name the target app (approved at install — zero
         *  runtime prompts). The target answers even when it's closed (the
         *  host boots it headless). Resolves the handler's return value.
         *  `opts.timeoutMs` overrides the 30s default — long-running methods
         *  (the engine's runTurn) pass a longer budget. */
        call: (appId: string, method: string, args?: unknown, opts?: { timeoutMs?: number }) => Promise<unknown>;
        /** Every app-to-app API surface the OS currently has (built-in services
         *  first, then installed .aip apps): [{ appId, name, version, icon?,
         *  installed, builtIn, running, exports: [{ name, description?, params?,
         *  why?, tools? }], requests: [{ appId, methods, why }] }]. Read-only,
         *  no capability required — API discovery must be open to any app (a
         *  developer tool that can only see what it was pre-approved to call
         *  isn't a developer tool). Re-exports lib/appToAppApi.ts's
         *  listAppApis(); works headless (pure data, no window). */
        listApis: () => Promise<import('./appToAppApi').AppApiListing[]>;
    };
    /** OS metadata — no capability required (it's read-only, non-sensitive, and
     *  API discovery must work even for an app that hasn't asked for anything
     *  yet). See docs: the platform API registry (platform.apis()) is what keeps
     *  the four other prose doc surfaces from drifting out of sync with the
     *  real bridge — appBridge.ts + this metadata are the only source of truth. */
    platform: {
        /** { name: 'ChatOSS', version, os, arch?, osVersion? }. `os` is resolved
         *  host-side (Tauri), never sniffed from the APP's own navigator.userAgent
         *  — a sub-agent that shells out (the Code engine's system prompt) needs
         *  the REAL host OS to know how to quote commands. Works headless (pure
         *  metadata, no window). */
        info: () => Promise<{
            name: string;
            version: string;
            os: 'macos' | 'windows' | 'linux';
            arch?: string;
            osVersion?: string;
        }>;
        /** The machine-readable platform API registry (lib/platformApi.ts) —
         *  every namespace/method window.chatoss exposes, with its purpose,
         *  capability, signature, and headless/prompt/mutating flags. Plain
         *  data (structured-clone safe) so an app (the API Explorer) can render
         *  it without importing TypeScript source. Works headless. */
        apis: () => Promise<import('./platformApi').PlatformNamespaceDoc[]>;
    };
    /** ChatOSS-managed storage — a real directory tree the OS owns, one
     *  container per app, browsable by the user in the built-in Files app.
     *  NOT the user's disk (that's `files`, above) — see docs/drive-design.md
     *  §1 "files vs drive — never confuse these". Capability `drive` (declare-
     *  only, like sqlite/scopedData — an app writing into its own container is
     *  no more sensitive than its own SQLite file) covers this app's own
     *  container; a path starting with `_shared/` additionally requires the
     *  prompt-gated `driveShared` capability (the one drive path other apps'
     *  containers can see too). Reads and writes work headless (a background
     *  task producing a report is the point); `exportTo`/`importFrom` do not —
     *  they cross onto the user's REAL disk and additionally require
     *  `fileAccess`. */
    drive: {
        /** List one directory level of this app's container (or `_shared/…`).
         *  `''`/omitted = the container root. */
        list: (path?: string) => Promise<DriveEntry[]>;
        /** Stat one entry, or null if it doesn't exist. */
        stat: (path: string) => Promise<DriveEntry | null>;
        /** Read a file's contents. Base64 when `opts.binary`, else a decoded
         *  string. */
        readFile: (path: string, opts?: { binary?: boolean }) => Promise<string>;
        /** Write a file (creating parent directories as needed). `contents` is
         *  a plain string — base64 when `opts.binary`, else raw UTF-8 text
         *  (unlike files.writeFile, NOT an ArrayBuffer/Uint8Array/Blob; base64
         *  it first, e.g. documents.generate's bytesB64). Returns the written
         *  entry's { path, size, sha256 } — sha256 is the change-detection key
         *  the future cloud-backup queue drains on. */
        writeFile: (
            path: string,
            contents: string,
            opts?: { binary?: boolean; mime?: string },
        ) => Promise<{ path: string; size: number; sha256: string }>;
        /** Create a directory (and its parents). */
        mkdir: (path: string) => Promise<{ path: string }>;
        /** Move/rename an entry within the container. */
        move: (from: string, to: string) => Promise<{ path: string }>;
        /** Copy an entry within the container. */
        copy: (from: string, to: string) => Promise<{ path: string }>;
        /** Remove an entry. Soft-deletes into `.trash/` unless
         *  `opts.permanent`. Returns the count actually removed. */
        remove: (path: string, opts?: { permanent?: boolean }) => Promise<{ removed: number }>;
        /** This app's container usage: { bytes, files, quotaBytes } (quotaBytes
         *  is null when unbounded). */
        usage: () => Promise<{ bytes: number; files: number; quotaBytes: number | null }>;
        /** Subscribe to changes in this app's own container (never `_shared`
         *  — usage() carries the same restriction). 🔴 Like approvals.onPending,
         *  the returned unsubscribe CANNOT cross the postMessage boundary (a
         *  handle can't survive it) — the proxy hands the app a best-effort
         *  no-op, and the real teardown path is dispose() when the app's
         *  session ends. */
        onChanged: (cb: () => void) => () => void;
        /** Copy a drive file OUT to a real path on the user's disk (a save-as).
         *  Requires `fileAccess` in addition to `drive`/`driveShared` — this is
         *  the one drive call that touches the user's REAL disk. Refused
         *  headless (Phase 3 §5 file-dialog rules apply: no window to save
         *  from). */
        exportTo: (path: string, destAbsolutePath: string) => Promise<{ bytes: number }>;
        /** Copy a real file IN from the user's disk. `srcAbsolutePath` must be
         *  inside a folder this app already picked (files.pickFolder) — the
         *  same consent boundary as appInstall.install/preview.launch. Requires
         *  `fileAccess`. Refused headless. */
        importFrom: (srcAbsolutePath: string, path: string) => Promise<{ path: string; size: number }>;
    };
    /** Runtime-only (not exposed to apps): the app moved to the foreground
     *  (true) or background (false). Backgrounding parks its embedded native
     *  web views offscreen (they float above all DOM and would otherwise cover
     *  the now-visible app); foregrounding restores them to their last rects. */
    setVisible: (visible: boolean) => void;
    /** Runtime-only (not exposed to apps): a host overlay (the consent modal)
     *  is covering the screen (true) — park the embedded native views while it
     *  shows. A native view floats above ALL DOM, including the modal, so
     *  without this the prompt renders BEHIND the web view: invisible and
     *  unanswerable (the user is stuck). Independent of setVisible — clearing
     *  it restores views only if the app is also foregrounded. */
    setObscured: (obscured: boolean) => void;
    /** Runtime-only (not exposed to apps): invoke the app's registered background
     *  handler for `taskId` and await it. Waits until the app has registered one
     *  (via background.onTask); rejects if the app never registers a handler
     *  (bounded by the caller's time budget, which force-disposes the session).
     *  Used only by the headless background-run path (lib/backgroundApi.ts). */
    runBackgroundTask: (taskId: string) => Promise<void>;
    /** Runtime-only (not exposed to apps): tear down live subscriptions. */
    dispose: () => void;
}

/** Runtime-provided hooks the bridge needs but the app never sees. */
export interface BridgeHooks {
    /** The app iframe's current rect in main-window logical px. Used to
     *  translate an app-viewport rect into window coordinates for embedded
     *  webviews (the app can't know its own iframe's on-screen position) AND to
     *  CLIP them to the iframe: a native view can't be z-ordered under DOM, so
     *  clipping is the only way it stays out of the host chrome (titlebar/dock)
     *  when the app scrolls it partially out of its own viewport. */
    getFrameRect?: () => { x: number; y: number; width?: number; height?: number } | null;
    /** True when this bridge belongs to a HEADLESS background run (no window).
     *  Window-dependent capabilities refuse/no-op; see the headless guards. */
    headless?: boolean;
    /** The runtime session id — the app-to-app API runtime uses it so the
     *  bridge's apps.registerApi can attach handlers to THIS session. */
    sessionId?: string;
    /** Roots the HOST seeds into this session's pickedRoots at build time.
     *  Used when the app-to-app runtime boots a built-in SERVICE headless on
     *  behalf of a caller: the caller's own picked roots (user-consented via a
     *  native dialog in the caller's app) are seeded so the service's default
     *  tool executor can work in the same folders. Host-written only — app JS
     *  can never add roots (pickFolder is window-only). */
    seedRoots?: string[];
}

/**
 * Build the window.chatoss.* bridge for one app, scoped to its manifest.
 * The runtime injects this into the app's sandboxed iframe.
 */
export const buildAppBridge = (manifest: AppManifest, hooks?: BridgeHooks): ChatossBridge => {
    const builtIn = isBuiltInManifest(manifest);
    const appId = manifest.id;
    const appName = manifest.name;

    // A capability is usable only if the app DECLARED it (manifest) AND the user
    // hasn't switched it off in the per-app Permissions modal (a 'denied' grant,
    // via approvals.setCapabilityEnabled). Built-ins are pre-approved. This is the
    // single gate every capability method below consults: undeclared OR disabled
    // → capOff returns true → the method refuses (its existing reject/null path).
    const capOff = (capability: AppCapability): boolean =>
        !builtIn && (!hasCapability(manifest, capability) || !isCapabilityEnabled(appId, capability));

    // ── Drive path → capability (docs/drive-design.md §4) ────────────────────
    // A drive path is a KEY, not an OS path (never '/'-split with path.sep
    // logic) — 'own container' vs 'the cross-app _shared space' is decided by
    // its FIRST segment alone. Any argument landing in `_shared/…` escalates
    // the whole call to the prompt-gated `driveShared`; every other path stays
    // on the declare-only `drive`.
    const SHARED_DRIVE_PREFIX = '_shared';
    const isSharedDrivePath = (path?: string): boolean => {
        const p = String(path ?? '').replace(/^\/+/, '');
        return p === SHARED_DRIVE_PREFIX || p.startsWith(`${SHARED_DRIVE_PREFIX}/`);
    };
    const driveCapFor = (...paths: Array<string | undefined>): AppCapability =>
        paths.some((p) => isSharedDrivePath(p)) ? 'driveShared' : 'drive';
    const driveCapError = (...paths: Array<string | undefined>): string =>
        driveCapFor(...paths) === 'driveShared'
            ? 'This app has not declared the driveShared capability (needed for a "_shared/…" path).'
            : 'This app has not declared the drive capability.';
    // driveApi.ts's `containerId` is EITHER an app's own sanitized id OR the
    // literal '_shared' sentinel — the on-disk siblings drive/<appId>/… and
    // drive/_shared/… (design doc §2). The path handed to driveApi is relative
    // to WHICHEVER container that is, so a leading '_shared/' segment must be
    // stripped here — it already became the container id, not part of the key.
    const driveContainerAndPath = (path?: string): { containerId: string; path: string } => {
        const p = String(path ?? '').replace(/^\/+/, '');
        if (p === SHARED_DRIVE_PREFIX) return { containerId: SHARED_DRIVE_PREFIX, path: '' };
        if (p.startsWith(`${SHARED_DRIVE_PREFIX}/`)) {
            return { containerId: SHARED_DRIVE_PREFIX, path: p.slice(SHARED_DRIVE_PREFIX.length + 1) };
        }
        return { containerId: appId, path: p };
    };
    // move/copy take ONE containerId for both endpoints — driveApi.ts has no
    // cross-container primitive. Reject rather than silently operate on the
    // wrong container when `from`/`to` disagree about which one they're in.
    const driveContainerForPair = (
        from?: string,
        to?: string,
    ): { containerId: string; from: string; to: string } | { error: string } => {
        const a = driveContainerAndPath(from);
        const b = driveContainerAndPath(to);
        if (a.containerId !== b.containerId) {
            return { error: 'drive.move/copy cannot cross between an app container and the shared space — export/import through separate calls instead.' };
        }
        return { containerId: a.containerId, from: a.path, to: b.path };
    };

    // HEADLESS background runs (Phase 3 §5): the app boots with NO window, so
    // window-dependent capabilities refuse rather than paint/prompt over
    // whatever the user is actually doing. Working set: data/scopedData, http,
    // chat, web, notifications, clipboard WRITE, scoped tools. Refused: webview
    // (a native view would float over the user's screen), file dialogs +
    // read/write + drops, global shortcuts, terminal, clipboard READ (silently
    // reading the clipboard on a schedule is a spyware vector), openExternal
    // (popping the browser from an invisible run), and GLOBAL tool registration
    // (the session dies within the run budget).
    const headless = !!hooks?.headless;
    const headlessRefusal = (what: string): Error =>
        new Error(`${what} is not available in a headless background run (the app has no window).`);

    // Translate a rect from the app's OWN iframe viewport (CSS px) into main-
    // window logical px for embedded webviews — CLIPPED to the iframe's bounds.
    // A native view floats above ALL DOM and cannot be clipped by CSS, so when
    // the app scrolls its embed box partially out of its viewport (negative y),
    // an unclipped view would paint over the host chrome (the app titlebar, the
    // dock). Clipping to the iframe is the only honest containment: partial
    // overlap → the visible intersection; fully outside → null (park offscreen).
    // Falls back to a passthrough if the runtime didn't supply frame dimensions
    // (e.g. browser preview).
    const toWindowRect = (
        rect?: { x: number; y: number; width: number; height: number },
    ): { x: number; y: number; width: number; height: number } | null => {
        const r = rect ?? { x: 0, y: 0, width: 800, height: 600 };
        const frame = hooks?.getFrameRect?.() ?? { x: 0, y: 0 };
        let x = Number(r.x) || 0;
        let y = Number(r.y) || 0;
        let width = Number(r.width) > 0 ? Number(r.width) : 1;
        let height = Number(r.height) > 0 ? Number(r.height) : 1;
        const frameW = Number(frame.width);
        const frameH = Number(frame.height);
        if (frameW > 0 && frameH > 0) {
            const left = Math.max(x, 0);
            const top = Math.max(y, 0);
            const right = Math.min(x + width, frameW);
            const bottom = Math.min(y + height, frameH);
            if (right - left < 1 || bottom - top < 1) return null; // fully out of the app's viewport
            x = left;
            y = top;
            width = right - left;
            height = bottom - top;
        }
        return {
            x: (Number(frame.x) || 0) + x,
            y: (Number(frame.y) || 0) + y,
            width,
            height,
        };
    };

    // Pre-index the manifest's store requests for quick lookup by key/toolName.
    const dataRequestMap = new Map<string, DataStoreRequest>();
    for (const req of manifest.dataStoreRequests ?? []) {
        dataRequestMap.set(req.key, req);
    }
    const toolsRequestMap = new Map<string, ToolsStoreRequest>();
    for (const req of manifest.toolsStoreRequests ?? []) {
        toolsRequestMap.set(req.toolName, req);
    }

    // Scoped tools (in-memory, per app — never enter the global store).
    const scopedToolDefs: ToolDefinition[] = [];

    // Wrap an app-provided global-tool handler into the engines' executor
    // contract: JSON-string args in, string result out ("Error: …" on failure).
    const attachExecutor = (ownerId: string, toolName: string, handler: (args: unknown) => unknown): void => {
        registerToolExecutor(ownerId, toolName, async (argsJson: string) => {
            let args: unknown = argsJson;
            try {
                args = JSON.parse(argsJson);
            } catch {
                // leave as the raw string if the model sent non-JSON
            }
            const result = await handler(args);
            return typeof result === 'string' ? result : JSON.stringify(result ?? 'ok');
        });
    };

    // Drag-and-drop subscribers.
    const dropSubscribers = new Set<DropCallback>();

    // Folders this app picked via pickFolder(). listDir/watch may ONLY operate
    // on these roots or paths inside them — a path from pickFolder() is the
    // user's explicit consent to access that subtree. Tracked here (the JS
    // authority) and re-checked in Rust (defense-in-depth, canonicalized).
    const pickedRoots = new Set<string>();

    // Host-seeded roots (BridgeHooks.seedRoots): the app-to-app runtime seeds a
    // built-in SERVICE's headless session with the CALLING app's picked roots,
    // so the service's default executor can work in folders the caller's user
    // already consented to. Seeded at build, before the kv restore below.
    for (const root of hooks?.seedRoots ?? []) {
        if (typeof root === 'string' && root) pickedRoots.add(root);
    }

    // ── Persist + restore picked roots across sessions ──────────────────────
    // pickedRoots is per-bridge-session + in-memory, so a fresh HEADLESS
    // background session (no window, brand-new bridge) starts with NO roots and
    // therefore can't touch the folders the user already picked — even though
    // the user already consented via a native dialog in a prior visible run.
    // We persist the roots per app under the host kv table (Rust
    // save_picked_roots / load_picked_roots) so a headless session can seed its
    // pickedRoots from them on build. This is consent-preserving: the roots were
    // user-picked via a native dialog, and an app can NEVER add roots headless
    // (pickFolder is window-only below), so restoring them re-grants only what
    // the user already granted. The keys are HOST-written only — app JS can't
    // touch them directly (they live behind the bridge, never on window.chatoss).
    //
    // Seeding is async: buildAppBridge fires it immediately (loadPickedRoots),
    // but the first files call may race it. `rootsReady` resolves once seeding
    // finishes (or fails safely to the empty set); each files operation awaits
    // it first so a rooted path is never refused because seeding hasn't landed.
    let rootsReady: Promise<void>;
    const ensureRootsSeeded = async (): Promise<void> => {
        // If a prior seed already landed (pickedRoots non-empty), don't re-fetch —
        // the visible run that picked them is the source of truth and a stale
        // persisted list could double-add. The lazy re-seed only helps the FIRST
        // access of a fresh session that raced the boot seed.
        if (pickedRoots.size > 0) return;
        try {
            const stored = await loadPickedRoots(appId);
            if (Array.isArray(stored) && pickedRoots.size === 0) {
                for (const root of stored) {
                    if (typeof root === 'string' && root) pickedRoots.add(root);
                }
            }
        } catch {
            // Off-desktop / a corrupt row — fall back to the empty set. A missing
            // root drops file access, never grants it; the user re-picks in a
            // visible run.
        }
    };
    rootsReady = ensureRootsSeeded();

    // Live file watchers (id → unsubscribe). The proxy picks the id and calls
    // watch(path, cb, id); unwatch(id) stops it. Torn down on session close.
    const watchers = new Map<string, () => void>();

    // Live data.onChanged / webview.on subscriptions — torn down on session close.
    const subscriptions: Array<() => void> = [];

    // Owner key for this session's app-scoped pending-approval listeners
    // (approvals.onPending below). 🔴 The RUNTIME SESSION id, not the app id — a
    // relaunch is a new owner, and appRuntime's session close releases exactly
    // this key. A bridge built without a session id (a host-internal build) still
    // gets a stable key so the per-owner cap bounds it; its listeners are torn
    // down by dispose()'s unsubscribe instead.
    const approvalListenerOwner = hooks?.sessionId ?? `bridge:${appId}`;

    // Global shortcuts this app registered (accelerator strings). They fire even
    // when the app is backgrounded, so they MUST be unregistered when the session
    // ends (dispose) — the callback target (this iframe) is gone by then.
    const registeredShortcuts = new Set<string>();

    // Embedded webview ids this app created. They're native child views that
    // float above ALL DOM, so they MUST be closed when the app's session ends
    // (dispose) AND hidden offscreen when the app is backgrounded (setVisible) —
    // otherwise they keep painting over whatever app is now on screen.
    const embeddedViewIds = new Set<string>();
    // Last VISIBLE window-px rect per embedded view, so we can restore it when
    // the app is foregrounded again. Only updated while visible.
    const embeddedLastRects = new Map<string, { x: number; y: number; width: number; height: number }>();
    // Whether this app is the foreground (visible) app, and whether a host
    // overlay (the consent modal) is covering the screen. Embedded views show
    // only when visible AND not obscured; otherwise they're parked offscreen and
    // app-driven bounds updates are ignored (an app can't know it's hidden; its
    // scroll/resize tracker keeps firing).
    let appVisible = true;
    let appObscured = false;
    const effectiveVisible = (): boolean => appVisible && !appObscured;
    const OFFSCREEN = { x: -100000, y: -100000, width: 16, height: 16 };

    // Live persistent-PTY sessions this app spawned (terminal.spawn). The proxy
    // owns the session id (it can't be the returned handle — function-valued
    // methods can't cross postMessage), so it calls terminal.write/resize/kill/
    // onData/onExit by id. Torn down (killed) on session close (dispose) so a
    // backgrounded app doesn't leave orphan PTY children running forever.
    const liveTerminals = new Map<string, AppTerminalSession>();
    // Live pipe-based process sessions (window.chatoss.process) — same shape as
    // liveTerminals: the proxy owns the id, the host dispatches by it.
    const liveProcesses = new Map<string, ProcessSession>();
    // Park every embedded view offscreen (show=false) or restore each to its
    // last known on-screen rect (show=true). The app's own scroll/resize tracker
    // re-fires as its container becomes visible, correcting any staleness — the
    // restore here is the immediate one.
    const applyEmbeddedVisibility = (show: boolean): void => {
        for (const id of embeddedViewIds) {
            if (show) {
                const r = embeddedLastRects.get(id);
                if (r) void setEmbeddedBounds(id, r.x, r.y, r.width, r.height);
            } else {
                void setEmbeddedBounds(id, OFFSCREEN.x, OFFSCREEN.y, OFFSCREEN.width, OFFSCREEN.height);
            }
        }
    };

    // Background-task handler (headless scheduled runs). The app registers ONE
    // handler via background.onTask; the runtime invokes it per fire
    // (runBackgroundTask) and awaits it within the run's time budget. Per-session
    // (a headless run builds a fresh bridge), so there's no cross-run leakage.
    let backgroundHandler: ((taskId: string) => unknown) | null = null;
    let markBackgroundReady: () => void = () => {};
    const backgroundReady = new Promise<void>((resolve) => {
        markBackgroundReady = resolve;
    });

    // Initialize scoped data for this app.
    void initScopedDataStore(appId);

    return {
        v1: 'chatoss.v1',

        manifest: {
            get: () => manifest,
        },

        // ── Global Data Store ──────────────────────────────────────────────
        data: {
            get: (key: string) => globalDataGet(key),

            set: async (key: string, value: unknown): Promise<boolean> => {
                if (builtIn) {
                    await globalDataSet(key, value, appId);
                    return true;
                }
                // External apps: use requestSet with the manifest justification.
                const justification = dataRequestMap.get(key);
                if (!justification) {
                    console.warn(`[chatoss] App "${appName}" tried to set data key "${key}" not declared in its manifest.`);
                    return false;
                }
                return globalDataRequestSet(key, value, appId, appName, {
                    what: justification.what,
                    why: justification.why,
                });
            },

            // 🔴 EPHEMERAL publish — the high-frequency sibling of set(). Same
            // gate (built-in pass-through, external → declared key + grant), but
            // it only touches the in-memory cache and this window's subscribers:
            // no SQLite upsert, no cross-window broadcast. Token streaming used
            // set(), so a 5,000-token turn meant ~5,000 invokes + ~5,000 SQLite
            // writes + ~5,000 reload broadcasts.
            publish: async (key: string, value: unknown): Promise<boolean> => {
                if (builtIn) {
                    globalDataPublish(key, value, appId);
                    return true;
                }
                const justification = dataRequestMap.get(key);
                if (!justification) {
                    console.warn(`[chatoss] App "${appName}" tried to publish data key "${key}" not declared in its manifest.`);
                    return false;
                }
                return globalDataRequestPublish(key, value, appId, appName, {
                    what: justification.what,
                    why: justification.why,
                });
            },

            requestSet: async (key: string, value: unknown): Promise<boolean> => {
                if (builtIn) {
                    await globalDataSet(key, value, appId);
                    return true;
                }
                const justification = dataRequestMap.get(key);
                return globalDataRequestSet(
                    key,
                    value,
                    appId,
                    appName,
                    justification ?? { what: `Write to ${key}`, why: 'Not declared in manifest.' },
                );
            },

            onChanged: (key: string, callback: (value: unknown) => void): void => {
                let last = globalDataGet(key);
                const unsubscribe = subscribeGlobalData(() => {
                    const next = globalDataGet(key);
                    if (Object.is(next, last)) return;
                    last = next;
                    callback(next);
                });
                subscriptions.push(unsubscribe);
            },
        },

        // ── App-scoped data (never shared) ──────────────────────────────────
        scopedData: {
            get: (key: string) => scopedGet(appId, key),
            set: (key: string, value: unknown) => scopedSet(appId, key, value),
            delete: (key: string) => scopedDelete(appId, key),
            list: () => scopedListKeys(appId),
            keys: () => scopedListKeys(appId),
        },

        // ── Global Tools Store ─────────────────────────────────────────────
        tools: {
            register: async (def: ToolDefinition, handler?: (args: unknown) => unknown): Promise<boolean> => {
                // Headless: a background run's session dies within the run budget,
                // so publishing a global tool is meaningless — and its executor
                // would clobber the visible session's (the registry keys by app id).
                if (headless) return false;
                if (builtIn) {
                    await registerTool(def, appId);
                    return true;
                }
                const justification = toolsRequestMap.get(def.function.name);
                if (!justification) {
                    console.warn(`[chatoss] App "${appName}" tried to register tool "${def.function.name}" not declared in its manifest.`);
                    return false;
                }
                const ok = await requestRegisterTool(def, appId, appName, {
                    description: justification.description,
                    why: justification.why,
                });
                if (ok && handler) attachExecutor(appId, def.function.name, handler);
                return ok;
            },

            requestRegister: async (def: ToolDefinition, handler?: (args: unknown) => unknown): Promise<boolean> => {
                if (headless) return false; // see register above
                if (builtIn) {
                    await registerTool(def, appId);
                    return true;
                }
                const justification = toolsRequestMap.get(def.function.name);
                const ok = await requestRegisterTool(def, appId, appName, justification ?? {
                    description: def.function.description,
                    why: 'Not declared in manifest.',
                });
                if (ok && handler) attachExecutor(appId, def.function.name, handler);
                return ok;
            },

            list: () => getGlobalTools(),
        },

        // ── App-scoped tools (never shared) ─────────────────────────────────
        scopedTools: {
            register: (def: ToolDefinition): void => {
                // Registered as-is: the app's own runTurn calls advertise ONLY
                // its tools (global tools are excluded for external apps), so
                // tool-call names come back exactly as the author wrote them.
                scopedToolDefs.push(def);
            },
            list: () => [...scopedToolDefs],
        },

        // ── Global AI Chat API ──────────────────────────────────────────────
        chat: {
            listModels: async () => {
                if (capOff('chatApi')) {
                    throw new Error('This app has not declared the chatApi capability.');
                }
                return listAppChatModels();
            },
            getDefaultModel: async () => {
                if (capOff('chatApi')) {
                    throw new Error('This app has not declared the chatApi capability.');
                }
                return getDefaultModel();
            },
            runTurn: (options) => {
                // Check capability.
                if (capOff('chatApi')) {
                    return Promise.reject(new Error('This app has not declared the chatApi capability.'));
                }
                const model = options.model?.trim() || getDefaultModel();
                const advertised = listAppChatModels().find((entry) => entry.id === model);
                if (!builtIn && advertised && !advertised.available) {
                    return Promise.reject(
                        new Error(advertised.unavailableReason || `The model "${advertised.name}" is unavailable.`),
                    );
                }
                return chatRunTurn({
                    messages: options.messages as Parameters<typeof chatRunTurn>[0]['messages'],
                    model,
                    tools: [...scopedToolDefs, ...(options.tools ?? [])],
                    onToken: options.onToken,
                    onThinking: options.onThinking,
                    onToolCall: options.onToolCall,
                    onToolProgress: options.onToolProgress,
                    signal: options.signal,
                    think: options.think,
                    effort: options.effort,
                    // External apps' chats see ONLY their own tools — they can't
                    // silently invoke MCP or built-in tools the user wired up
                    // for ChatOSS's own agents.
                    advertiseGlobalTools: builtIn,
                    // Web tools are advertised + auto-dispatched when the app
                    // declared the webSearch capability (and web search is
                    // actually available — signed-in Ollama account or paid plan).
                    webSearch: !capOff('webSearch'),
                });
            },
        },

        // ── Global Web API ──────────────────────────────────────────────────
        web: {
            search: (query: string, maxResults?: number) => {
                if (capOff('webSearch')) {
                    return Promise.reject(new Error('This app has not declared the webSearch capability.'));
                }
                if (!isWebSearchAvailable()) {
                    return Promise.reject(
                        new Error(
                            'Web search is unavailable — sign in to an Ollama account or upgrade to a paid ChatOSS plan.',
                        ),
                    );
                }
                return ollamaWebSearch(String(query ?? ''), maxResults ?? 5);
            },
            fetch: (url: string) => {
                if (capOff('webSearch')) {
                    return Promise.reject(new Error('This app has not declared the webSearch capability.'));
                }
                if (!isWebSearchAvailable()) {
                    return Promise.reject(
                        new Error(
                            'Web fetch is unavailable — sign in to an Ollama account or upgrade to a paid ChatOSS plan.',
                        ),
                    );
                }
                return ollamaWebFetch(String(url ?? ''));
            },
        },

        // ── Web-content window (capability "webview") ───────────────────────
        // Opens a real top-level window whose navigation the OS locks to the
        // manifest's webviewAllowlist (enforced in Rust). The allowlist ALWAYS
        // comes from the manifest here — never from app-supplied args — so app
        // code cannot widen its own firewall.
        webview: {
            open: (opts: { url: string; title?: string; width?: number; height?: number }) => {
                if (headless) return Promise.reject(headlessRefusal('webview.open'));
                if (capOff('webview')) {
                    return Promise.reject(new Error('This app has not declared the webview capability.'));
                }
                return openWebview({
                    url: String(opts?.url ?? ''),
                    allow: manifest.webviewAllowlist ?? [],
                    title: opts?.title,
                    width: opts?.width,
                    height: opts?.height,
                });
            },
            close: (id: string) => {
                if (capOff('webview')) return Promise.resolve();
                embeddedViewIds.delete(String(id ?? ''));
                return closeWebview(String(id ?? ''));
            },
            embed: (opts: { url: string; rect: { x: number; y: number; width: number; height: number } }) => {
                // Headless: a native view would float over whatever the user is
                // actually doing — there is no app window to anchor it to.
                if (headless) return Promise.reject(headlessRefusal('webview.embed'));
                if (capOff('webview')) {
                    return Promise.reject(new Error('This app has not declared the webview capability.'));
                }
                // A rect fully outside the app's viewport creates the view parked
                // offscreen; the app's scroll tracker brings it on as it scrolls in.
                const win = toWindowRect(opts?.rect) ?? OFFSCREEN;
                return embedWebview({
                    url: String(opts?.url ?? ''),
                    allow: manifest.webviewAllowlist ?? [],
                    x: win.x,
                    y: win.y,
                    width: win.width,
                    height: win.height,
                }).then((res) => {
                    if (res && res.id) {
                        // Track it so dispose() tears it down and setVisible() can
                        // hide/restore it.
                        embeddedViewIds.add(res.id);
                        embeddedLastRects.set(res.id, win);
                        if (!effectiveVisible()) {
                            void setEmbeddedBounds(res.id, OFFSCREEN.x, OFFSCREEN.y, OFFSCREEN.width, OFFSCREEN.height);
                        }
                    }
                    return res;
                });
            },
            setBounds: (opts: { id: string; rect: { x: number; y: number; width: number; height: number } }) => {
                if (capOff('webview')) return Promise.resolve();
                const rect = opts?.rect;
                // Ignore degenerate rects: an app's scroll/resize tracker reports
                // 0×0 while its container is display:none (backgrounded), and
                // applying that would corrupt the saved on-screen position.
                if (!rect || Number(rect.width) <= 0 || Number(rect.height) <= 0) return Promise.resolve();
                const id = String(opts?.id ?? '');
                // Clipped to the iframe (null = the box scrolled fully out of the
                // app's viewport → park; it comes back as the app scrolls it in).
                const win = toWindowRect(rect) ?? OFFSCREEN;
                // While backgrounded or obscured by a host overlay, keep the view
                // parked offscreen (setVisible/setObscured own its position) —
                // don't let the app move it onto another app or over the modal.
                if (!effectiveVisible()) return Promise.resolve();
                embeddedLastRects.set(id, win);
                return setEmbeddedBounds(id, win.x, win.y, win.width, win.height);
            },
            navigate: (opts: { id: string; url: string }) => {
                if (headless) return Promise.reject(headlessRefusal('webview.navigate'));
                if (capOff('webview')) {
                    return Promise.reject(new Error('This app has not declared the webview capability.'));
                }
                return navigateEmbedded(String(opts?.id ?? ''), String(opts?.url ?? ''), manifest.webviewAllowlist ?? []);
            },
            on: (id: string, callback: (event: EmbeddedWebviewEvent) => void): void => {
                if (capOff('webview')) return;
                const unlisten = onEmbeddedEvent(String(id ?? ''), (ev) => {
                    try {
                        callback(ev);
                    } catch {
                        // an app callback throwing must not break the event stream
                    }
                });
                subscriptions.push(unlisten);
            },
            goBack: (id: string) => {
                if (capOff('webview')) return Promise.resolve();
                return embeddedHistory(String(id ?? ''), 'back');
            },
            goForward: (id: string) => {
                if (capOff('webview')) return Promise.resolve();
                return embeddedHistory(String(id ?? ''), 'forward');
            },
            reload: (id: string) => {
                if (capOff('webview')) return Promise.resolve();
                return embeddedHistory(String(id ?? ''), 'reload');
            },
        },

        // ── OS notifications (capability "notifications") ───────────────────
        // Prompt-gated on first use for external apps (trusted apps auto-allow);
        // the manifest capability check below is the hard gate app JS can't skip.
        notifications: {
            send: (opts: { title: string; body?: string }) => {
                if (capOff('notifications')) {
                    return Promise.reject(new Error('This app has not declared the notifications capability.'));
                }
                return sendNotification(
                    { title: String(opts?.title ?? ''), body: opts?.body },
                    { appId, appName, builtIn },
                );
            },
        },

        // ── System clipboard (capabilities "clipboardRead" / "clipboardWrite") ──
        // Read and write gate SEPARATELY: an app can copy out (`clipboardWrite`)
        // without being able to read what the user last copied (`clipboardRead`).
        // Prompt-gated on first use for external apps (trusted apps auto-allow);
        // the manifest capability check below is the hard gate app JS can't skip.
        clipboard: {
            readText: () => {
                // Headless: silently reading whatever the user last copied, on a
                // schedule, with no window — a spyware vector. Write stays allowed
                // (Phase 3 §5); read requires a visible app.
                if (headless) return Promise.reject(headlessRefusal('clipboard.readText'));
                if (capOff('clipboardRead')) {
                    return Promise.reject(new Error('This app has not declared the clipboardRead capability.'));
                }
                return readClipboardText();
            },
            writeText: (text: string) => {
                if (capOff('clipboardWrite')) {
                    return Promise.reject(new Error('This app has not declared the clipboardWrite capability.'));
                }
                return writeClipboardText(String(text ?? ''));
            },
        },

        // ── Host HTTP (capability "hostHttp") ───────────────────────────────
        // A no-CORS fetch bounded to the manifest httpAllowlist + a Rust SSRF guard
        // (loopback/private/link-local/metadata blocked; redirects not followed).
        // The allowlist ALWAYS comes from the manifest here — never from app args —
        // so app code cannot widen its own reach. A host NOT on the allowlist gets
        // a per-request approval prompt (scoped to that host; "Allow always"
        // persists) — the complete-version flow: declared hosts run silently,
        // undeclared hosts ask once per host.
        http: {
            request: (opts: { url: string; method?: string; headers?: Record<string, string>; body?: string }) => {
                if (capOff('hostHttp')) {
                    return Promise.reject(new Error('This app has not declared the hostHttp capability.'));
                }
                const url = String(opts?.url ?? '').trim();
                if (!url) {
                    return Promise.reject(new Error('http.request needs a url.'));
                }
                let host = '';
                try {
                    host = new URL(url).hostname;
                } catch {
                    return Promise.reject(new Error('http.request needs a valid http/https URL.'));
                }
                const allow = [...(manifest.httpAllowlist ?? [])];
                const declared = allow.some((entry) => host === entry || host.endsWith(`.${entry}`));
                if (declared) {
                    return hostHttpRequest(
                        {
                            url,
                            method: opts?.method,
                            headers: opts?.headers,
                            body: opts?.body,
                        },
                        allow,
                    );
                }
                // Undeclared host → per-request approval (scoped to the host, so
                // "Allow always" covers future requests to it). Headless runs
                // can't prompt — reject with a clear error instead of hanging
                // (the settle guarantee would deny after 5 minutes anyway).
                if (headless) {
                    return Promise.reject(
                        new Error(
                            `Blocked: ${host} is not on this app's httpAllowlist, and a headless run cannot ask for approval.`,
                        ),
                    );
                }
                return requestApproval({
                    appId,
                    appName,
                    capability: 'hostHttp',
                    scope: host,
                    what: `Make an HTTP ${String(opts?.method ?? 'GET').toUpperCase()} request to ${host}`,
                    why: 'This host is not on the app\u2019s declared httpAllowlist.',
                }).then((decision) => {
                    if (decision === 'denied') {
                        throw new Error(
                            `Blocked: ${host} is not on this app's httpAllowlist and the request was denied.`,
                        );
                    }
                    // Approved for this request — the Rust SSRF guard still applies.
                    allow.push(host);
                    return hostHttpRequest(
                        {
                            url,
                            method: opts?.method,
                            headers: opts?.headers,
                            body: opts?.body,
                        },
                        allow,
                    );
                });
            },
        },

        // ── Global keyboard shortcuts (capability "globalShortcut") ─────────
        // Manifest-declared accelerators, prompt-gated per accelerator. The app's
        // callback is invoked (over the bridge) whenever the OS hotkey fires.
        shortcuts: {
            register: (accelerator: string, callback: () => void) => {
                // Headless: the session dies within the run budget; a system-wide
                // hotkey pointed at a dying iframe is pointless (and prompts).
                if (headless) return Promise.reject(headlessRefusal('shortcuts.register'));
                if (capOff('globalShortcut')) {
                    return Promise.reject(new Error('This app has not declared the globalShortcut capability.'));
                }
                const accel = String(accelerator ?? '').trim();
                // The manifest bounds WHICH accelerators the app may register.
                if (!builtIn && !(manifest.shortcuts ?? []).includes(accel)) {
                    return Promise.reject(new Error(`"${accel}" is not in this app's declared "shortcuts".`));
                }
                return registerShortcut(accel, { appId, appName, builtIn }, () => {
                    try {
                        callback();
                    } catch {
                        // an app callback throwing must not break anything host-side
                    }
                }).then((ok) => {
                    if (ok) registeredShortcuts.add(accel);
                    return ok;
                });
            },
            unregister: (accelerator: string) => {
                // Cleanup always works (even if the capability was later toggled off).
                if (!builtIn && !hasCapability(manifest, 'globalShortcut')) return Promise.resolve();
                const accel = String(accelerator ?? '').trim();
                registeredShortcuts.delete(accel);
                return unregisterShortcut(accel);
            },
        },

        // ── Open-external (capability "openExternal") ───────────────────────
        // Hand a URL to the default browser / mail client, bounded to the manifest
        // openExternalAllowlist (http/https) + mailto, enforced in Rust. The
        // allowlist ALWAYS comes from the manifest here — never from app args.
        openExternal: {
            open: (url: string) => {
                // Headless: popping the user's browser from an invisible run is
                // hijack-adjacent — require a visible app (a user-driven click).
                if (headless) return Promise.reject(headlessRefusal('openExternal.open'));
                if (capOff('openExternal')) {
                    return Promise.reject(new Error('This app has not declared the openExternal capability.'));
                }
                return openExternalUrl(String(url ?? ''), manifest.openExternalAllowlist ?? []);
            },
        },

        // ── Background tasks (capability "background") ──────────────────────
        // The app registers ONE handler; the host scheduler fires it headless per
        // due task (runBackgroundTask below). Registration is gated by capOff so a
        // toggled-off cap can't register a handler; the scheduler also refuses to
        // fire a disabled task, so this is defense-in-depth.
        background: {
            onTask: (callback: (taskId: string) => void | Promise<void>) => {
                if (capOff('background')) return;
                backgroundHandler = typeof callback === 'function' ? callback : null;
                if (backgroundHandler) markBackgroundReady();
            },
            // Deliberately NOT capability-gated: harmless mount info any app may
            // read to gate load-time side effects (a visible mount gets false).
            isHeadlessRun: () => headless,
        },

        // ── Global Terminal API ─────────────────────────────────────────────
        terminal: {
            requestSession: (opts: { justification: string }) => {
                // Headless: a per-command consent prompt from an invisible run has
                // no context the user can judge — terminal requires a visible app.
                if (headless) return Promise.resolve(null);
                if (capOff('terminal')) {
                    return Promise.resolve(null);
                }
                return requestTerminalSession({
                    appId,
                    appName,
                    justification: opts.justification,
                    builtIn,
                });
            },

            exec: (command: string, opts?: { cwd?: string | null; timeoutMs?: number; signal?: AbortSignal }) => {
                if (capOff('terminal')) {
                    return Promise.resolve(null);
                }
                // HEADLESS runs (background tasks, closed windows) can't prompt,
                // so only the manifest-DECLARED prefixes (install-approved) may
                // run; anything else is auto-denied with a clear error. The
                // settle guarantee would deny after 5 minutes anyway — this is
                // the immediate, honest answer.
                if (headless) {
                    const prefix = String(command ?? '').trim().split(/\s+/)[0] || '';
                    const declared = (manifest.terminalCommandPrefixes ?? []).includes(prefix);
                    if (!declared) {
                        return Promise.reject(
                            new Error(
                                `Blocked: "${prefix}" is not in this app's declared terminalCommandPrefixes, and a headless run cannot ask for approval.`,
                            ),
                        );
                    }
                }
                // Manifest-declared prefixes were disclosed + approved at install;
                // they run without a runtime prompt. Undeclared prefixes prompt.
                return terminalExec(
                    command,
                    {
                        appId,
                        appName,
                        justification: 'Run commands on the terminal.',
                        builtIn,
                        preApprovedPrefixes: manifest.terminalCommandPrefixes,
                    },
                    opts,
                );
            },

            // Persistent interactive PTY session (terminal.spawn). The proxy
            // owns the session id (a handle object can't cross postMessage), so
            // spawn returns ONLY the id; write/resize/kill/onData/onExit are then
            // called by id. Approval is per command-PREFIX, like exec.
            spawn: (
                cmd: string,
                opts?: { args?: string[]; cwd?: string | null; cols?: number; rows?: number },
            ): Promise<string | null> => {
                if (capOff('terminal')) {
                    return Promise.resolve(null);
                }
                // HEADLESS runs: declared prefixes only (install-approved
                // consent); undeclared commands are auto-denied — no window to
                // prompt in.
                if (headless) {
                    const prefix = String(cmd ?? '').trim().split(/\s+/)[0] || '';
                    const declared = (manifest.terminalCommandPrefixes ?? []).includes(prefix);
                    if (!declared) {
                        return Promise.reject(
                            new Error(
                                `Blocked: "${prefix}" is not in this app's declared terminalCommandPrefixes, and a headless run cannot ask for approval.`,
                            ),
                        );
                    }
                }
                return spawnTerminalSession(
                    String(cmd ?? ''),
                    {
                        appId,
                        appName,
                        justification: 'Run commands on the terminal.',
                        builtIn,
                        preApprovedPrefixes: manifest.terminalCommandPrefixes,
                        // The `background` capability is the install-approved
                        // "runs while its window is closed" opt-in — sessions
                        // from such apps survive the quit flush and re-attach
                        // on next launch.
                        keepOnQuit: manifest.capabilities.includes('background'),
                    },
                    opts,
                ).then((session) => {
                    if (!session) return null;
                    liveTerminals.set(session.id, session);
                    return session.id;
                });
            },

            // Coding-agent CLI launcher (terminal.spawnCodingAgent). Same
            // approval gate + session handle as spawn, but the host builds the
            // claude/codex auto-approval permission flags (--permission-mode
            // acceptEdits / --full-auto, or the bypass-everything variants) so
            // a sub-agent CLI never stalls in 'manual mode' waiting for an
            // edit-approval prompt. Approval is scoped to the agent binary
            // ('claude' | 'codex') as the command prefix, like spawn.
            spawnCodingAgent: (
                agent: 'claude' | 'codex',
                opts?: {
                    permissionMode?: 'acceptEdits' | 'bypassPermissions' | 'default';
                    model?: string;
                    cwd?: string | null;
                    cols?: number;
                    rows?: number;
                    extraArgs?: string[];
                },
            ): Promise<string | null> => {
                if (capOff('terminal')) {
                    return Promise.resolve(null);
                }
                // HEADLESS runs: declared prefixes only (install-approved
                // consent); undeclared commands are auto-denied — no window to
                // prompt in.
                if (headless) {
                    const prefix = String(agent ?? '').trim().split(/\s+/)[0] || '';
                    const declared = (manifest.terminalCommandPrefixes ?? []).includes(prefix);
                    if (!declared) {
                        return Promise.reject(
                            new Error(
                                `Blocked: "${prefix}" is not in this app's declared terminalCommandPrefixes, and a headless run cannot ask for approval.`,
                            ),
                        );
                    }
                }
                return spawnCodingAgentSession(
                    {
                        agent: String(agent ?? '') as 'claude' | 'codex',
                        appId,
                        appName,
                        justification: 'Run commands on the terminal.',
                        builtIn,
                        preApprovedPrefixes: manifest.terminalCommandPrefixes,
                        // The `background` capability is the install-approved
                        // "runs while its window is closed" opt-in — sessions
                        // from such apps survive the quit flush and re-attach
                        // on next launch.
                        keepOnQuit: manifest.capabilities.includes('background'),
                    },
                    opts,
                ).then((session) => {
                    if (!session) return null;
                    liveTerminals.set(session.id, session);
                    return session.id;
                });
            },

            write: (id: string, data: string): Promise<void> => {
                const session = liveTerminals.get(String(id ?? ''));
                return session ? session.write(String(data ?? '')) : Promise.resolve();
            },

            // key/paste are the input-fidelity pair (see terminalApi.ts): an app
            // can neither force a read boundary nor see the child's bracketed-paste
            // mode, so write(text) + write('\r') gets read as ONE paste by an Ink
            // TUI and the '\r' never submits. Unknown id no-ops, like write above.
            key: (id: string, name: string): Promise<void> => {
                const session = liveTerminals.get(String(id ?? ''));
                return session ? session.key(String(name ?? '')) : Promise.resolve();
            },

            paste: (id: string, text: string): Promise<boolean> => {
                const session = liveTerminals.get(String(id ?? ''));
                return session ? session.paste(String(text ?? '')) : Promise.resolve(false);
            },

            modes: (id: string): Promise<{ bracketedPaste: boolean }> => {
                const session = liveTerminals.get(String(id ?? ''));
                return session ? session.modes() : Promise.resolve({ bracketedPaste: false });
            },

            resize: (id: string, cols: number, rows: number): Promise<void> => {
                const session = liveTerminals.get(String(id ?? ''));
                return session ? session.resize(Number(cols), Number(rows)) : Promise.resolve();
            },

            kill: (id: string): Promise<void> => {
                const sid = String(id ?? '');
                const session = liveTerminals.get(sid);
                if (session) {
                    liveTerminals.delete(sid);
                    return session.kill();
                }
                return Promise.resolve();
            },

            // Subscribe to OUTPUT chunks / the EXIT event. The callback crosses
            // the postMessage boundary as a {__chatossCb} marker the parent
            // hydrates into an invoke-back function (same plumbing as webview.on
            // and data.onChanged). Returns void; the proxy holds its own
            // unsubscribe so the app can stop listening.
            onData: (id: string, callback: (chunk: string, seq: number) => void): void => {
                const session = liveTerminals.get(String(id ?? ''));
                if (!session) return;
                const unsubscribe = session.onData((chunk, seq) => {
                    try {
                        callback(chunk, seq);
                    } catch {
                        // an app callback throwing must not break the output stream
                    }
                });
                subscriptions.push(unsubscribe);
            },

            onExit: (id: string, callback: (code: number | null) => void): void => {
                const session = liveTerminals.get(String(id ?? ''));
                if (!session) return;
                const unsubscribe = session.onExit((code) => {
                    try {
                        callback(code);
                    } catch {
                        // an app callback throwing must not break the exit stream
                    }
                });
                subscriptions.push(unsubscribe);
            },

            // Read the accumulated output so far (everything the PTY has emitted
            // since spawn, up to ~64KB — older content trimmed from the front).
            // { since: seq } returns only what arrived after that onData chunk.
            // Lets an AI agent check the current terminal state at any time,
            // not just via streaming onData from the first chunk.
            getOutput: (id: string, opts?: { since?: number }): string => {
                const session = liveTerminals.get(String(id ?? ''));
                return session ? session.getOutput(opts) : '';
            },

            // The current VISIBLE screen (ANSI interpreted by the host's headless
            // xterm per session) + the cursor position. Orchestrator apps read
            // these instead of scraping raw escape sequences and guessing.
            getScreen: (id: string): Promise<ScreenSnapshot> => {
                const session = liveTerminals.get(String(id ?? ''));
                return session
                    ? session.getScreen()
                    : Promise.resolve({ lines: [], cursor: { x: 0, y: 0 }, cols: 0, rows: 0 });
            },

            getCursor: (id: string): Promise<{ x: number; y: number }> => {
                const session = liveTerminals.get(String(id ?? ''));
                return session ? session.getCursor() : Promise.resolve({ x: 0, y: 0 });
            },

            // Busy/waiting state (plan doc Phase 3) — the "is the agent's turn
            // done" signal, observed from the PTY's foreground process group.
            isWaitingForInput: (id: string): Promise<boolean | 'unsupported'> => {
                const session = liveTerminals.get(String(id ?? ''));
                // 🔴 An unknown session id resolves 'unsupported', NOT false.
                // Both booleans are lies here: `false` reads as "still working"
                // (an orchestrator polls forever on a session that no longer
                // exists) and `true` reads as "the turn is done" (it declares a
                // vanished agent finished). 'unsupported' is the honest third
                // state the union exists for — see waitingFromState in pty.ts.
                return session ? session.isWaitingForInput() : Promise.resolve('unsupported');
            },

            onStateChange: (id: string, callback: (state: TerminalState) => void): void => {
                const session = liveTerminals.get(String(id ?? ''));
                if (!session) return;
                const unsubscribe = session.onStateChange((state) => {
                    try {
                        callback(state);
                    } catch {
                        // an app callback throwing must not break the state stream
                    }
                });
                subscriptions.push(unsubscribe);
            },

            // 🔴 Degenerate-output detection + prompt answering. These three were
            // advertised for a long time (appBridgeProxy.js builds them onto every
            // session handle, and projectContext.ts documents them for app authors)
            // with NO host handler, so every call rejected with "Unknown bridge
            // method: terminal.onDegenerateOutput" (dispatchBridgeCall looks the
            // method up by name on the namespace object). The implementations
            // already existed on the internal session handle — these are keyed by
            // session id exactly like write/resize/kill/onData/onExit above, with
            // the same gating: spawn() did the capability + headless check, so an
            // unknown id simply no-ops.
            onDegenerateOutput: (
                id: string,
                callback: (info: { pattern: string; count: number; kind: 'repetition' | 'incoherent' }) => void,
            ): void => {
                const session = liveTerminals.get(String(id ?? ''));
                if (!session) return;
                const unsubscribe = session.onDegenerateOutput((info) => {
                    try {
                        callback(info);
                    } catch {
                        // an app callback throwing must not break the detector
                    }
                });
                subscriptions.push(unsubscribe);
            },

            getDegenerateInfo: (
                id: string,
            ): Promise<{ pattern: string; count: number; kind: 'repetition' | 'incoherent' } | null> => {
                const session = liveTerminals.get(String(id ?? ''));
                return Promise.resolve(session ? session.getDegenerateInfo() : null);
            },

            answerPrompt: (id: string, optionIndex: number): Promise<string | null> => {
                const session = liveTerminals.get(String(id ?? ''));
                return session ? session.answerPrompt(Number(optionIndex)) : Promise.resolve(null);
            },

            // ── Persistent sessions (survive window close + app restart) ──────
            // The OS records every spawn()'d session's metadata + output history
            // in SQLite, so an app can show the user what ran before (even after
            // a full restart) and re-adopt a still-running session. These are
            // read-only w.r.t. the live registry except reattach/killSession.

            // All sessions this app spawned, newest first, live or from a
            // previous run: [{ id, command, cwd, createdAt, lastActiveAt, live }].
            listSessions: (): Promise<unknown[]> => {
                if (capOff('terminal')) return Promise.resolve([]);
                return listTerminalSessions().then((sessions) =>
                    sessions.filter((s) => s.appId === appId),
                );
            },

            // Metadata + the FULL persisted output history for one session
            // (outputB64 — base64; decode with atob()). live: true means the
            // process is still running in this app run.
            attachSession: (id: string): Promise<unknown | null> => {
                if (capOff('terminal')) return Promise.resolve(null);
                return attachTerminalSession(String(id ?? ''));
            },

            // Turn a still-running session's id back into a LIVE handle (same
            // shape as spawn(): onData/onExit/write/paste/key/resize/kill).
            // Returns null for sessions from a previous run (process gone).
            reattachSession: (id: string): Promise<unknown | null> => {
                if (capOff('terminal')) return Promise.resolve(null);
                return reattachTerminalSession(String(id ?? '')).then((session) => {
                    if (!session) return null;
                    liveTerminals.set(session.id, session);
                    return session.id;
                });
            },

            // Kill the live process (if any) + delete the persisted record.
            killSession: (id: string): Promise<void> => {
                if (capOff('terminal')) return Promise.resolve();
                const sid = String(id ?? '');
                liveTerminals.delete(sid);
                return killTerminalSession(sid);
            },
        },

        // ── Pending-approval observability ─────────────────────────────────
        // Read-only window into the calling app's OWN unanswered prompts
        // (filtered by appId — an app can never see another app's). No
        // capability declaration and no prompt: this is observability only, so
        // a terminal.spawn/exec call blocked on the permission modal can show
        // "waiting for your approval" instead of timing out silently.
        approvals: {
            pending: () => filterApprovalsForApp(listPendingApprovals(), appId),
            // 🔴 App-scoped AND owner-keyed, never the host-wide
            // subscribePendingApprovals. The unsubscribe this returns cannot
            // cross the iframe boundary (appBridgeProxy.js hands the app a no-op
            // instead), so the ONLY teardown paths are dispose() below and
            // releaseAppApprovalListeners(sessionId) in appRuntime's session
            // close — hence the owner key. Scoping to appId also closes the
            // timing side channel: a host-wide listener fired on OTHER apps'
            // prompt activity, telling app A exactly when app B got prompted.
            onPending: (cb: () => void) => {
                const unsubscribe = subscribeAppPendingApprovals(approvalListenerOwner, appId, cb);
                subscriptions.push(unsubscribe);
                return unsubscribe;
            },
        },

        // ── Global File API + drag-drop ─────────────────────────────────────
        files: {
            onDrop: (callback: DropCallback): (() => void) => {
                if (headless) return () => {}; // no window → no drops; inert
                if (capOff('fileDrop')) {
                    console.warn(`[chatoss] App "${appName}" has not declared the fileDrop capability.`);
                    return () => {};
                }
                dropSubscribers.add(callback);
                return () => dropSubscribers.delete(callback);
            },

            openDialog: (opts?: { filters?: Array<{ name: string; extensions: string[] }>; multiple?: boolean }) => {
                // Headless: a native dialog popping with no app window is exactly
                // the "prompt out of nowhere" the trust model forbids. Files are
                // not in the headless working set (Phase 3 §5) — dialogs resolve
                // null (their normal cancelled/denied shape), read/write reject.
                if (headless) return Promise.resolve(null);
                if (capOff('fileAccess')) {
                    return Promise.resolve(null);
                }
                return openFileDialog({
                    appId,
                    appName,
                    justification: 'Open a file from your computer.',
                    builtIn,
                    filters: opts?.filters,
                    multiple: opts?.multiple,
                });
            },

            saveDialog: (opts?: { filters?: Array<{ name: string; extensions: string[] }>; defaultPath?: string }) => {
                if (headless) return Promise.resolve(null); // see openDialog above
                if (capOff('fileAccess')) {
                    return Promise.resolve(null);
                }
                return saveFileDialog({
                    appId,
                    appName,
                    justification: 'Save a file to your computer.',
                    builtIn,
                    filters: opts?.filters,
                    defaultPath: opts?.defaultPath,
                });
            },

            readFile: (path: string, opts?: { binary?: boolean }) => {
                if (capOff('fileAccess')) {
                    return Promise.reject(new Error('This app has not declared the fileAccess capability.'));
                }
                // Headless: refuse ONLY when there are no seeded picked roots.
                // A fresh headless session seeds its pickedRoots from the host
                // kv table (the roots the user picked in a prior visible run),
                // so a rooted read/write/list/search is allowed — consent was
                // already given via the native dialog. pickFolder/openDialog/
                // saveDialog stay refused headless (they need a window to prompt).
                if (headless) {
                    return rootsReady.then(() => {
                        if (pickedRoots.size === 0) {
                            return Promise.reject(headlessRefusal('files.readFile'));
                        }
                        // Binary reads return base64 (bytes survive the postMessage
                        // boundary intact); text reads return the decoded string.
                        if (opts?.binary) return fileReadBinary(path);
                        return fileRead(path);
                    });
                }
                // Binary reads return base64 (bytes survive the postMessage
                // boundary intact); text reads return the decoded string.
                if (opts?.binary) return fileReadBinary(path);
                return fileRead(path);
            },

            writeFile: (path: string, contents: string | ArrayBuffer | Uint8Array | Blob) => {
                if (capOff('fileAccess')) {
                    return Promise.reject(new Error('This app has not declared the fileAccess capability.'));
                }
                // Headless: refuse only when no seeded roots (see readFile above).
                if (headless) {
                    return rootsReady.then(() => {
                        if (pickedRoots.size === 0) {
                            return Promise.reject(headlessRefusal('files.writeFile'));
                        }
                        return fileWrite(path, contents);
                    });
                }
                return fileWrite(path, contents);
            },

            pickFolder: () => {
                if (headless) return Promise.resolve(null); // see openDialog above
                if (capOff('fileAccess')) {
                    return Promise.resolve(null);
                }
                return pickFolder({
                    appId,
                    appName,
                    justification: 'Pick a folder from your computer.',
                    builtIn,
                }).then((folder) => {
                    // Track the picked root so listDir/watch can confine to it.
                    // A null means the user cancelled/denied — nothing to track.
                    if (typeof folder === 'string' && folder) {
                        pickedRoots.add(folder);
                        // Persist the picked roots so a fresh HEADLESS session can
                        // restore them (consent-preserving: the user just picked
                        // this folder via a native dialog). Fire-and-forget — a
                        // failure to persist never blocks the visible pick, and
                        // the in-memory set is the live authority this session.
                        savePickedRoots(appId, Array.from(pickedRoots)).catch(() => {});
                    }
                    return folder;
                });
            },

            listDir: (path: string) => {
                if (capOff('fileAccess')) {
                    return Promise.reject(new Error('This app has not declared the fileAccess capability.'));
                }
                // Only allow listing a picked root or a path inside one. This
                // is the JS authority; Rust re-checks (canonicalized) as a
                // second layer. Reject with a clear error (not a silent []).
                const run = (): Promise<DirEntry[]> => {
                    const roots = Array.from(pickedRoots);
                    if (roots.length === 0) {
                        return Promise.reject(
                            new Error('files.listDir needs a path from files.pickFolder() — pick a folder first.'),
                        );
                    }
                    return fileListDir(String(path ?? ''), roots);
                };
                // Headless: seed roots first (async), then enforce confinement.
                // Refuse only when there are still no roots after seeding.
                if (headless) {
                    return rootsReady.then(() => {
                        if (pickedRoots.size === 0) return Promise.reject(headlessRefusal('files.listDir'));
                        return run();
                    });
                }
                return run();
            },

            search: (query: string, opts?: AppSearchOptions) => {
                if (capOff('fileAccess')) {
                    return Promise.reject(new Error('This app has not declared the fileAccess capability.'));
                }
                // Confined to picked roots exactly like listDir — the JS bridge
                // is the authority on what the app picked; Rust re-checks.
                const run = (): Promise<AppSearchResult> => {
                    const roots = Array.from(pickedRoots);
                    if (roots.length === 0) {
                        return Promise.reject(
                            new Error('files.search needs a path from files.pickFolder() — pick a folder first.'),
                        );
                    }
                    return fileSearch(String(query ?? ''), roots, opts ?? {});
                };
                // Headless: seed roots first (async), then enforce confinement.
                if (headless) {
                    return rootsReady.then(() => {
                        if (pickedRoots.size === 0) return Promise.reject(headlessRefusal('files.search'));
                        return run();
                    });
                }
                return run();
            },

            watch: (path: string, cb: (events: WatchEvent[]) => void, id: string): void => {
                if (capOff('fileAccess')) {
                    console.warn(`[chatoss] App "${appName}" has not declared the fileAccess capability.`);
                    return;
                }
                const start = (): void => {
                    const roots = Array.from(pickedRoots);
                    if (roots.length === 0) {
                        console.warn('[chatoss] files.watch needs a path from files.pickFolder() — pick a folder first.');
                        return;
                    }
                    // Stop any prior watcher with the same id (re-watch replaces).
                    const prior = watchers.get(id);
                    if (prior) prior();
                    const unsubscribe = watchPath(String(path ?? ''), roots, cb);
                    watchers.set(id, unsubscribe);
                };
                // Headless: seed roots first (async), then start if rooted. The
                // call returns void immediately; the watcher attaches once roots
                // land. Inert (no-op) when there are still no roots after seeding.
                if (headless) {
                    rootsReady.then(() => {
                        if (pickedRoots.size === 0) return; // nothing to watch
                        start();
                    });
                    return;
                }
                start();
            },

            unwatch: (id: string): void => {
                const unsubscribe = watchers.get(id);
                if (unsubscribe) {
                    unsubscribe();
                    watchers.delete(id);
                }
            },
        },

        // ── Document generation (capability "documents", declare-only) ─────
        // The OS bundles the office/image generators (jspdf, xlsx, docx,
        // pptxgenjs) and builds real file bytes in the host, so an app exports a
        // PDF/Word/Excel/PowerPoint/image with no vendored library and no
        // window.print() (blocked in the sandbox). The bytes come back as base64
        // (survives the postMessage bridge); the app writes them via the File API.
        // Pure convenience — no machine access, no network — so declare-only.
        documents: {
            generate: (options) => {
                if (capOff('documents')) {
                    return Promise.reject(new Error('This app has not declared the documents capability.'));
                }
                // Headless background runs MAY generate documents — there's no
                // window dependency (the bytes stay in the sandbox; nothing is
                // shown or saved without a separate fileAccess grant, which is
                // itself refused headless). Keep it in the headless working set.
                return generateDocument(options as Parameters<typeof generateDocument>[0]);
            },

            save: async (options) => {
                if (capOff('documents')) {
                    return null;
                }
                // saveDialog + writeFile are fileAccess-gated and refuse headless.
                if (headless) return null;
                if (capOff('fileAccess')) {
                    return null;
                }
                const result = await generateDocument(options as Parameters<typeof generateDocument>[0]);
                const path = await saveFileDialog({
                    appId,
                    appName,
                    justification: 'Save a generated document to your computer.',
                    builtIn,
                    filters: [{ name: result.ext.toUpperCase(), extensions: [result.ext] }],
                    defaultPath: options?.defaultPath,
                });
                if (!path) return null;
                await fileWrite(path, base64ToBytes(result.bytesB64));
                return path;
            },

            base64ToBytes: (b64: string) => base64ToBytes(String(b64 ?? '')),
        },

        // ── Kanban boards (capability "boards", declare-only) ───────────────
        // Read the user's Kanban boards and create/move/update their cards and
        // columns — the SAME store the Kanban section uses (via the module-level
        // registry). Declare-only: it touches no machine resources and no network.
        // An app may create, move, update, or delete boards, cards, and columns
        // (createBoard/deleteBoard mirror the Kanban section's "New project" /
        // delete actions). Works headless (a background run may read/move/create
        // cards and boards without a window).
        boards: {
            list: () => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    return Promise.resolve(listBoards());
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            get: (id: string) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    return Promise.resolve(getBoard(String(id ?? '')));
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            createBoard: (name?: string, folderId?: string | null) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    const id = createKanbanBoard(name, folderId);
                    return Promise.resolve(id);
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            // Pure data — no board is read, so it needs the capability only for
            // consistency with the rest of the namespace.
            toolDefs: () => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                return Promise.resolve(boardToolDefs);
            },

            deleteBoard: (boardId: string) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    deleteKanbanBoard(String(boardId ?? ''));
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            moveCard: (boardId: string, cardId: string, toColumnId: string, toIndex?: number) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    moveBoardCard(String(boardId ?? ''), String(cardId ?? ''), String(toColumnId ?? ''), toIndex);
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            updateCard: (boardId, cardId, fields) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    updateBoardCard(String(boardId ?? ''), String(cardId ?? ''), fields ?? {});
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            createCard: (boardId, fields) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    const id = createBoardCard(String(boardId ?? ''), fields ?? { title: '', columnId: '' });
                    return Promise.resolve(id);
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            createColumn: (boardId, fields) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    const id = createBoardColumn(String(boardId ?? ''), fields ?? { name: '' });
                    return Promise.resolve(id);
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            // ── Full-parity operations (delete, reorder, subtasks, labels, ────
            // ── comments, attachments) — same store methods the UI uses. ──────
            deleteCard: (boardId, cardId) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    deleteBoardCard(String(boardId ?? ''), String(cardId ?? ''));
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            renameColumn: (boardId, columnId, name) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    renameBoardColumn(String(boardId ?? ''), String(columnId ?? ''), String(name ?? ''));
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            deleteColumn: (boardId, columnId) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    deleteBoardColumn(String(boardId ?? ''), String(columnId ?? ''));
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            reorderColumns: (boardId, orderedColumnIds) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    reorderBoardColumns(
                        String(boardId ?? ''),
                        Array.isArray(orderedColumnIds) ? orderedColumnIds.map(String) : [],
                    );
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            addSubtask: (boardId, cardId, title) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    const id = addBoardSubtask(String(boardId ?? ''), String(cardId ?? ''), String(title ?? ''));
                    return Promise.resolve(id);
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            updateSubtask: (boardId, cardId, subtaskId, fields) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    updateBoardSubtask(
                        String(boardId ?? ''),
                        String(cardId ?? ''),
                        String(subtaskId ?? ''),
                        fields ?? {},
                    );
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            deleteSubtask: (boardId, cardId, subtaskId) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    deleteBoardSubtask(String(boardId ?? ''), String(cardId ?? ''), String(subtaskId ?? ''));
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            createLabel: (boardId, name) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    const id = createBoardLabel(String(boardId ?? ''), String(name ?? ''));
                    return Promise.resolve(id);
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            renameLabel: (boardId, labelId, name) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    renameBoardLabel(String(boardId ?? ''), String(labelId ?? ''), String(name ?? ''));
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            deleteLabel: (boardId, labelId) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    deleteBoardLabel(String(boardId ?? ''), String(labelId ?? ''));
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            addLabelOption: (boardId, labelId, name, color) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    const id = addBoardLabelOption(
                        String(boardId ?? ''),
                        String(labelId ?? ''),
                        String(name ?? ''),
                        color,
                    );
                    return Promise.resolve(id);
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            updateLabelOption: (boardId, labelId, optionId, fields) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    updateBoardLabelOption(
                        String(boardId ?? ''),
                        String(labelId ?? ''),
                        String(optionId ?? ''),
                        fields ?? {},
                    );
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            deleteLabelOption: (boardId, labelId, optionId) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    deleteBoardLabelOption(String(boardId ?? ''), String(labelId ?? ''), String(optionId ?? ''));
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            setCardLabel: (boardId, cardId, labelId, optionId) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    setBoardCardLabel(
                        String(boardId ?? ''),
                        String(cardId ?? ''),
                        String(labelId ?? ''),
                        String(optionId ?? ''),
                    );
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            clearCardLabel: (boardId, cardId, labelId) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    clearBoardCardLabel(String(boardId ?? ''), String(cardId ?? ''), String(labelId ?? ''));
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            addComment: (boardId, cardId, text, author) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    const id = addBoardComment(
                        String(boardId ?? ''),
                        String(cardId ?? ''),
                        String(text ?? ''),
                        author === 'user' ? 'user' : 'agent',
                    );
                    return Promise.resolve(id);
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            updateComment: (boardId, cardId, commentId, text) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    updateBoardComment(
                        String(boardId ?? ''),
                        String(cardId ?? ''),
                        String(commentId ?? ''),
                        String(text ?? ''),
                    );
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            deleteComment: (boardId, cardId, commentId) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    deleteBoardComment(String(boardId ?? ''), String(cardId ?? ''), String(commentId ?? ''));
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            addAttachment: (boardId, cardId, attachment) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    const id = addBoardAttachment(String(boardId ?? ''), String(cardId ?? ''), attachment ?? { name: '', dataUrl: '' });
                    return Promise.resolve(id);
                } catch (err) {
                    return Promise.reject(err);
                }
            },

            removeAttachment: (boardId, cardId, attachmentId) => {
                if (capOff('boards')) {
                    return Promise.reject(new Error('This app has not declared the boards capability.'));
                }
                try {
                    removeBoardAttachment(String(boardId ?? ''), String(cardId ?? ''), String(attachmentId ?? ''));
                    return Promise.resolve();
                } catch (err) {
                    return Promise.reject(err);
                }
            },
        },

        // ── Private SQLite databases (capability "sqlite", declare-only) ──────
        // The app's OWN storage — files live under <app-data-dir>/app-dbs/<app-id>/
        // and no other app can open them. Declare-only (no prompt), like
        // scopedData/chatApi. The bridge gate below is the first check; every
        // Rust command re-verifies the app's INSTALLED manifest declares
        // "sqlite" (src-tauri/src/app_db.rs), so app JS can't bypass it. The
        // app id is filled in HERE from the manifest, never from app args. An
        // app with no INSTALLED record is an in-development app the Create app
        // is previewing (forceInline); Rust gives it its own namespaced
        // database rather than an error — see authorize_app_db in app_db.rs.
        // open() returns only the sanitized name — the PROXY builds the handle
        // object client-side (a handle can't cross postMessage; functions are
        // stripped), exactly like terminal.spawn returns a session id. These
        // FLAT methods are the real surface (chatoss.db.exec(name, sql, params));
        // the handle from open() is sugar the proxy builds on top of them.
        db: {
            open: (name: string) => {
                if (capOff('sqlite')) {
                    return Promise.reject(new Error('This app has not declared the sqlite capability.'));
                }
                return appDbOpen(appId, String(name ?? ''));
            },
            // 🔴 `params` is threaded all the way to rusqlite (appDbApi.ts →
            // app_db_exec → bind_params). It used to be dropped here, so every
            // parameterised write an app made failed on placeholder count.
            exec: (name: string, sql: string, params?: unknown[]) => {
                if (capOff('sqlite')) {
                    return Promise.reject(new Error('This app has not declared the sqlite capability.'));
                }
                return appDbExec(appId, String(name ?? ''), String(sql ?? ''), params);
            },
            query: (name: string, sql: string, params?: unknown[]) => {
                if (capOff('sqlite')) {
                    return Promise.reject(new Error('This app has not declared the sqlite capability.'));
                }
                return appDbQuery(appId, String(name ?? ''), String(sql ?? ''), params);
            },
            close: (name: string) => {
                if (capOff('sqlite')) return Promise.resolve();
                return appDbClose(appId, String(name ?? ''));
            },
        },

        // ── appInstall (capability "appInstall", prompt-gated escalation) ────
        // A .aip app can package + install another .aip from a folder it picked
        // (the Create app's publish loop). The folder must be inside a picked
        // root; the escalation prompts on first use (never auto-allowed even
        // for trusted apps), and the installed app's OWN disclosure still shows.
        appInstall: {
            install: (folderPath: string) => {
                if (headless) return Promise.reject(headlessRefusal('appInstall.install'));
                if (capOff('appInstall')) {
                    return Promise.reject(new Error('This app has not declared the appInstall capability.'));
                }
                const abs = String(folderPath ?? '').trim();
                if (!abs) {
                    return Promise.reject(new Error('appInstall.install needs a folder path.'));
                }
                // Confine to picked roots: the folder must be one the app picked
                // (or inside one) — the same authority as files.listDir.
                // isPathInside handles separator style, drive-letter case and UNC
                // (see paths.ts); a `startsWith(root + '/')` prefix matched
                // NOTHING on Windows, where the dialog hands back `C:\proj` and
                // the app passes `C:/proj/app`.
                const roots = Array.from(pickedRoots);
                const root = roots.find((r) => isPathInside(abs, r));
                if (!root) {
                    return Promise.reject(
                        new Error(
                            'appInstall.install needs a path from files.pickFolder() — pick the app folder first.',
                        ),
                    );
                }
                return requestApproval({
                    appId,
                    appName,
                    capability: 'appInstall',
                    what: 'Package and install an app into ChatOSS',
                    why: 'Publish an app built in this app\u2019s project folder.',
                }).then((decision) => {
                    if (decision === 'denied') {
                        throw new Error('The app install was denied.');
                    }
                    // relativeUnderRoot returns '' for the root itself and never
                    // slices across a separator/case mismatch the way
                    // `abs.slice(root.length)` did.
                    const rel = relativeUnderRoot(root, abs) || '.';
                    return packageAndInstallApp(root, rel);
                });
            },
        },

        // ── preview (capability "preview", prompt-gated) ────────────────────
        // A .aip app can mount a sandboxed live preview of an app folder it
        // picked, with the full bridge injected. The preview iframe is
        // HOST-owned (PreviewOverlay in App.tsx) — the app's own sandboxed
        // frame cannot host a second bridge-injected frame.
        preview: {
            launch: (folderPath: string) => {
                if (headless) return Promise.reject(headlessRefusal('preview.launch'));
                if (capOff('preview')) {
                    return Promise.reject(new Error('This app has not declared the preview capability.'));
                }
                const abs = String(folderPath ?? '').trim();
                if (!abs) {
                    return Promise.reject(new Error('preview.launch needs a folder path.'));
                }
                // Confine to picked roots, like appInstall.install (same
                // cross-platform isPathInside test — see the note there).
                const roots = Array.from(pickedRoots);
                const root = roots.find((r) => isPathInside(abs, r));
                if (!root) {
                    return Promise.reject(
                        new Error('preview.launch needs a path from files.pickFolder() — pick the app folder first.'),
                    );
                }
                return requestApproval({
                    appId,
                    appName,
                    capability: 'preview',
                    what: 'Mount a live preview of an app folder',
                    why: 'Preview an app built in this app\u2019s project folder.',
                }).then(async (decision) => {
                    if (decision === 'denied') {
                        throw new Error('The preview was denied.');
                    }
                    // Validate the folder up front (same pipeline the preview
                    // overlay uses) so a bad folder surfaces a clear error.
                    const folder = await appFolderFromPath(abs);
                    const request = launchPreview(abs, folder.manifest.name);
                    return { id: request.id };
                });
            },

            reload: (id: string) => {
                if (capOff('preview')) return Promise.resolve();
                reloadPreview(String(id ?? ''));
                return Promise.resolve();
            },

            close: (id: string) => {
                if (capOff('preview')) return Promise.resolve();
                closePreview(String(id ?? ''));
                return Promise.resolve();
            },
        },

        // ── proposeTask (capability "proposeTask", declare-only) ─────────────
        // A .aip app can propose follow-up tasks as Start chips in the host UI.
        // The chip is inert until the user clicks Start (App.tsx wires the
        // handler to the Code engine's proposeTask).
        proposeTask: {
            propose: (opts: {
                title: string;
                description: string;
                projectRoot?: string;
                boardId?: string;
                worktree?: boolean;
            }) => {
                if (capOff('proposeTask')) {
                    return Promise.reject(new Error('This app has not declared the proposeTask capability.'));
                }
                const title = String(opts?.title ?? '').trim();
                if (!title) {
                    return Promise.reject(new Error('proposeTask.propose needs a non-empty title.'));
                }
                const description = String(opts?.description ?? '').trim();
                if (!description) {
                    return Promise.reject(new Error('proposeTask.propose needs a non-empty description.'));
                }
                const chip = proposeTaskChip({
                    title,
                    description,
                    appName,
                    ...(typeof opts?.projectRoot === 'string' && opts.projectRoot.trim()
                        ? { projectRoot: opts.projectRoot.trim() }
                        : {}),
                    ...(typeof opts?.boardId === 'string' && opts.boardId.trim()
                        ? { boardId: opts.boardId.trim() }
                        : {}),
                    ...(typeof opts?.worktree === 'boolean' ? { worktree: opts.worktree } : {}),
                });
                return Promise.resolve({ id: chip.id });
            },
        },

        // ── process (pipe-based subprocesses; rides the `terminal` capability) ─
        // The pipe-based sibling of terminal.spawn: MCP stdio servers and
        // subprocess protocols speak line-delimited JSON over plain pipes, not
        // a PTY. Same per-prefix approval as terminal.
        process: {
            spawn: (
                cmd: string,
                opts?: { args?: string[]; cwd?: string | null; env?: Record<string, string> },
            ): Promise<string | null> => {
                if (capOff('terminal')) {
                    return Promise.resolve(null);
                }
                // HEADLESS runs: declared prefixes only (same rule as
                // terminal.exec/spawn — install-approved consent, no window to
                // prompt in).
                if (headless) {
                    const prefix = String(cmd ?? '').trim().split(/\s+/)[0] || '';
                    const declared = (manifest.terminalCommandPrefixes ?? []).includes(prefix);
                    if (!declared) {
                        return Promise.reject(
                            new Error(
                                `Blocked: "${prefix}" is not in this app's declared terminalCommandPrefixes, and a headless run cannot ask for approval.`,
                            ),
                        );
                    }
                }
                return spawnProcessSession(
                    String(cmd ?? ''),
                    {
                        appId,
                        appName,
                        justification: 'Run commands on the terminal.',
                        builtIn,
                        preApprovedPrefixes: manifest.terminalCommandPrefixes,
                    },
                    opts,
                ).then((session) => {
                    if (!session) return null;
                    liveProcesses.set(session.id, session);
                    return session.id;
                });
            },

            write: (id: string, data: string): Promise<void> => {
                const session = liveProcesses.get(String(id ?? ''));
                return session ? session.write(String(data ?? '')) : Promise.resolve();
            },

            kill: (id: string): Promise<void> => {
                const sid = String(id ?? '');
                const session = liveProcesses.get(sid);
                if (session) {
                    liveProcesses.delete(sid);
                    return session.kill();
                }
                return Promise.resolve();
            },

            onData: (id: string, callback: (chunk: string) => void): void => {
                const session = liveProcesses.get(String(id ?? ''));
                if (!session) return;
                const unsubscribe = session.onData((chunk) => {
                    try {
                        callback(chunk);
                    } catch {
                        // an app callback throwing must not break the stream
                    }
                });
                subscriptions.push(unsubscribe);
            },

            onStderr: (id: string, callback: (chunk: string) => void): void => {
                const session = liveProcesses.get(String(id ?? ''));
                if (!session) return;
                const unsubscribe = session.onStderr((chunk) => {
                    try {
                        callback(chunk);
                    } catch {
                        // an app callback throwing must not break the stream
                    }
                });
                subscriptions.push(unsubscribe);
            },

            onExit: (id: string, callback: (code: number | null) => void): void => {
                const session = liveProcesses.get(String(id ?? ''));
                if (!session) return;
                const unsubscribe = session.onExit((code) => {
                    try {
                        callback(code);
                    } catch {
                        // an app callback throwing must not break the stream
                    }
                });
                subscriptions.push(unsubscribe);
            },
        },

        // ── secrets (capability "secrets", declare-only) ─────────────────────
        // OS-keychain-backed secrets, per-app namespaced by the HOST (the appId
        // is never taken from app args). Values never touch SQLite/localStorage.
        secrets: {
            set: (name: string, value: string) => {
                if (capOff('secrets')) {
                    return Promise.reject(new Error('This app has not declared the secrets capability.'));
                }
                return secretsSet(appId, String(name ?? ''), String(value ?? ''));
            },
            get: (name: string) => {
                if (capOff('secrets')) {
                    return Promise.reject(new Error('This app has not declared the secrets capability.'));
                }
                return secretsGet(appId, String(name ?? ''));
            },
            delete: (name: string) => {
                if (capOff('secrets')) {
                    return Promise.reject(new Error('This app has not declared the secrets capability.'));
                }
                return secretsDelete(appId, String(name ?? ''));
            },
            list: () => {
                if (capOff('secrets')) {
                    return Promise.reject(new Error('This app has not declared the secrets capability.'));
                }
                return secretsList(appId);
            },
        },

        // ── mcp (capability "mcp", prompt-gated) ─────────────────────────────
        // The MCP substrate exposed to .aip apps: the SAME Rust transports the
        // built-in Connect app uses. httpRequest prompts per server host (the
        // user's explicit approval of the URL is the guard — local MCP servers
        // are legitimate, so no blanket SSRF block); stdioStart prompts per
        // command prefix, like terminal.
        mcp: {
            httpRequest: (opts: {
                url: string;
                body: string;
                headers?: Record<string, string>;
                timeoutMs?: number;
            }) => {
                if (capOff('mcp')) {
                    return Promise.reject(new Error('This app has not declared the mcp capability.'));
                }
                const url = String(opts?.url ?? '').trim();
                if (!url) {
                    return Promise.reject(new Error('mcp.httpRequest needs a url.'));
                }
                let host = '';
                try {
                    host = new URL(url).hostname;
                } catch {
                    return Promise.reject(new Error('mcp.httpRequest needs a valid http/https URL.'));
                }
                if (headless) {
                    // The consent already happened (an ALWAYS grant for this
                    // host); a closed Connect app's headless MCP calls reuse it.
                    return hasAlwaysGrant(appId, 'mcp', host).then((granted) => {
                        if (!headlessMcpAllowed(granted, true)) {
                            throw new Error(`Blocked: a headless run cannot ask for approval to reach MCP server ${host}.`);
                        }
                        return mcpHttpRequest(url, String(opts?.body ?? ''), opts?.headers ?? {}, opts?.timeoutMs);
                    });
                }
                return requestApproval({
                    appId,
                    appName,
                    capability: 'mcp',
                    scope: host,
                    what: `Connect to the MCP server at ${host}`,
                    why: 'The app wants to use this MCP server\u2019s tools.',
                }).then((decision) => {
                    if (decision === 'denied') {
                        throw new Error(`Blocked: the connection to MCP server ${host} was denied.`);
                    }
                    return mcpHttpRequest(url, String(opts?.body ?? ''), opts?.headers ?? {}, opts?.timeoutMs);
                });
            },

            stdioStart: (opts: { command: string; args?: string[]; env?: Record<string, string> }) => {
                if (capOff('mcp')) {
                    return Promise.reject(new Error('This app has not declared the mcp capability.'));
                }
                const command = String(opts?.command ?? '').trim();
                if (!command) {
                    return Promise.reject(new Error('mcp.stdioStart needs a command.'));
                }
                const prefix = command.split(/\s+/)[0] || 'command';
                if (headless) {
                    // The consent already happened (an ALWAYS grant for this
                    // command prefix); a closed Connect app's headless MCP calls
                    // reuse it.
                    return hasAlwaysGrant(appId, 'mcp', prefix).then((granted) => {
                        if (!headlessMcpAllowed(granted, true)) {
                            throw new Error('Blocked: a headless run cannot ask for approval to start an MCP server.');
                        }
                        return mcpStdioStart(command, opts?.args ?? [], opts?.env ?? {});
                    });
                }
                return requestApproval({
                    appId,
                    appName,
                    capability: 'mcp',
                    scope: prefix,
                    what: `Start the MCP server: ${command.slice(0, 80)}${command.length > 80 ? '…' : ''}`,
                    why: 'The app wants to run this MCP server locally.',
                }).then((decision) => {
                    if (decision === 'denied') {
                        throw new Error('Starting the MCP server was denied.');
                    }
                    return mcpStdioStart(command, opts?.args ?? [], opts?.env ?? {});
                });
            },

            stdioRequest: (session: string, payload: string, requestId: string, timeoutMs?: number) => {
                if (capOff('mcp')) {
                    return Promise.reject(new Error('This app has not declared the mcp capability.'));
                }
                return mcpStdioRequest(String(session ?? ''), String(payload ?? ''), String(requestId ?? ''), timeoutMs);
            },

            stdioNotify: (session: string, payload: string) => {
                if (capOff('mcp')) {
                    return Promise.reject(new Error('This app has not declared the mcp capability.'));
                }
                return mcpStdioNotify(String(session ?? ''), String(payload ?? ''));
            },

            stdioStop: (session: string) => {
                if (capOff('mcp')) {
                    return Promise.reject(new Error('This app has not declared the mcp capability.'));
                }
                return mcpStdioStop(String(session ?? ''));
            },
        },

        // ── apps (the app-to-app API — no capability; the manifest's ─────────
        // ── apiExports/apiRequests are the consent, approved at install) ─────
        apps: {
            registerApi: (name: string, handler: (args: unknown) => unknown | Promise<unknown>) => {
                const method = String(name ?? '');
                const exported = manifest.apiExports ?? [];
                if (!exported.some((exp) => exp.name === method)) {
                    return Promise.reject(
                        new Error(
                            `"${method}" is not in this app's declared "apiExports" — declare it in app.json first.`,
                        ),
                    );
                }
                if (typeof handler !== 'function') {
                    return Promise.reject(new Error('apps.registerApi needs a handler function.'));
                }
                if (!hooks?.sessionId) {
                    return Promise.reject(new Error('apps.registerApi is unavailable in this runtime.'));
                }
                void import('./appToAppApi').then(({ registerApiHandler }) => {
                    registerApiHandler(hooks.sessionId as string, method, handler);
                });
                return Promise.resolve();
            },

            call: (appId: string, method: string, args?: unknown, opts?: { timeoutMs?: number }) => {
                const target = String(appId ?? '');
                const methodName = String(method ?? '');
                // The caller's manifest apiRequests must permit the target app +
                // method (install-approved consent — zero runtime prompts).
                // 🔴 apiRequestAllows is THE rule (appManifest.ts) — hand-rolling
                // `.find(req => req.appId === target)` here is what made a
                // WILDCARD `{ appId: '*' }` request unusable: the wildcard entry
                // never equals a concrete target id, so the fast path refused
                // every call the host router would have allowed.
                if (!apiRequestAllows(manifest, target, methodName)) {
                    const request = apiRequestFor(manifest, target);
                    return Promise.reject(
                        new Error(
                            request
                                ? `"${methodName}" is not in this app's declared apiRequests for "${target}" (declared: ${(request.methods ?? []).join(', ')}) — add it to the entry in app.json.`
                                : `This app has not declared "apiRequests" for "${target}" — declare it in app.json first (use "*" only if it genuinely cannot name its targets).`,
                        ),
                    );
                }
                return import('./appToAppApi').then(({ callAppApi }) =>
                    callAppApi(target, methodName, args, {
                        timeoutMs: opts?.timeoutMs,
                        // 🔴 Without this the host router skips
                        // enforceCallerDeclaration entirely, so every real .aip
                        // app's `apiRequests[].minVersion` pin stayed inert: the
                        // pin is checked in appToAppApi.ts, the only layer that
                        // knows the target's actual manifest version.
                        callerAppId: manifest.id,
                        // Seed a built-in service's headless session with THIS
                        // app's picked roots (user-consented here) so the
                        // service's default executor can work in the same
                        // folders on the caller's behalf.
                        seedRoots: Array.from(pickedRoots),
                    }),
                );
            },

            // ── API discovery (no capability — see the platform namespace) ────
            // Read-only: every app-to-app surface the OS has right now. Lazy-
            // imported like registerApi/call above (appToAppApi.ts is heavy —
            // it pulls in the built-in service registry).
            listApis: () => import('./appToAppApi').then(({ listAppApis }) => listAppApis()),
        },

        // ── platform (no capability — read-only OS metadata) ─────────────────
        // Exists so (a) an app can pick platform-appropriate behaviour without
        // sniffing its OWN navigator.userAgent (which describes the SANDBOXED
        // IFRAME's engine, not necessarily anything about the host a shelled-out
        // command runs on), and (b) the whole bridge surface is self-describing
        // (platform.apis()) — the fix for the doc-drift bug class this task
        // exists to end (see lib/platformApi.ts).
        platform: {
            info: async () => {
                // detectPlatform() (lib/desktop.ts) is the ONE place in this repo
                // that resolves the host OS — reusing it (rather than a second
                // UA-sniffing implementation here) means there is a single
                // answer to "what OS is this" that never drifts between callers.
                // 🔴 It is still a UA sniff, not a Tauri command — there is no
                // Rust command today that returns std::env::consts::OS/ARCH. This
                // is the "best host-side source available in TypeScript" the
                // task calls for; a real `get_platform_info` Rust command is the
                // follow-up (reported as a dependency).
                const { detectPlatform } = await import('./desktop');
                const os = detectPlatform();
                let version = '';
                try {
                    if (hasDesktopBridge()) {
                        const { getVersion } = await import('@tauri-apps/api/app');
                        version = await getVersion();
                    }
                } catch {
                    // Off-desktop (browser preview) or the command failed — an
                    // empty version string is honest; never fabricate one.
                }
                return { name: 'ChatOSS', version, os };
            },
            // Plain data (structured-clone safe) — the API Explorer renders this
            // directly without importing TypeScript source.
            apis: async () => {
                const { PLATFORM_API_REGISTRY } = await import('./platformApi');
                return PLATFORM_API_REGISTRY;
            },
        },

        // ── drive (capabilities "drive" / "driveShared") ─────────────────────
        // ChatOSS-managed storage — docs/drive-design.md §4. `drive` (declare-
        // only) covers THIS app's own container; a `_shared/…` path additionally
        // requires the prompt-gated `driveShared` (the cross-app space every
        // driveShared app can see). Reads/writes work headless; exportTo/
        // importFrom cross onto the user's REAL disk and refuse headless, same
        // as the File API.
        drive: {
            list: (path?: string) => {
                if (capOff(driveCapFor(path))) {
                    return Promise.reject(new Error(driveCapError(path)));
                }
                const { containerId, path: p } = driveContainerAndPath(path);
                return import('./driveApi').then(({ driveList }) => driveList(containerId, p));
            },
            stat: (path: string) => {
                if (capOff(driveCapFor(path))) {
                    return Promise.reject(new Error(driveCapError(path)));
                }
                const { containerId, path: p } = driveContainerAndPath(path);
                return import('./driveApi').then(({ driveStat }) => driveStat(containerId, p));
            },
            readFile: (path: string, opts?: { binary?: boolean }) => {
                if (capOff(driveCapFor(path))) {
                    return Promise.reject(new Error(driveCapError(path)));
                }
                const { containerId, path: p } = driveContainerAndPath(path);
                return import('./driveApi').then(({ driveReadFile }) => driveReadFile(containerId, p, opts));
            },
            // 🔴 `contents` is a plain string (base64 when `opts.binary`) — the
            // SAME contract driveApi.ts (the landed host half) exports. Unlike
            // files.writeFile, drive.writeFile does NOT accept an
            // ArrayBuffer/Uint8Array/Blob; a caller with binary bytes base64s
            // them first (documents.generate's bytesB64 is exactly that shape).
            writeFile: (path: string, contents: string, opts?: { binary?: boolean; mime?: string }) => {
                if (capOff(driveCapFor(path))) {
                    return Promise.reject(new Error(driveCapError(path)));
                }
                const { containerId, path: p } = driveContainerAndPath(path);
                return import('./driveApi').then(({ driveWriteFile }) => driveWriteFile(containerId, p, String(contents ?? ''), opts));
            },
            mkdir: (path: string) => {
                if (capOff(driveCapFor(path))) {
                    return Promise.reject(new Error(driveCapError(path)));
                }
                const { containerId, path: p } = driveContainerAndPath(path);
                return import('./driveApi').then(({ driveMkdir }) => driveMkdir(containerId, p));
            },
            move: (from: string, to: string) => {
                if (capOff(driveCapFor(from, to))) {
                    return Promise.reject(new Error(driveCapError(from, to)));
                }
                const resolved = driveContainerForPair(from, to);
                if ('error' in resolved) return Promise.reject(new Error(resolved.error));
                return import('./driveApi').then(({ driveMove }) => driveMove(resolved.containerId, resolved.from, resolved.to));
            },
            copy: (from: string, to: string) => {
                if (capOff(driveCapFor(from, to))) {
                    return Promise.reject(new Error(driveCapError(from, to)));
                }
                const resolved = driveContainerForPair(from, to);
                if ('error' in resolved) return Promise.reject(new Error(resolved.error));
                return import('./driveApi').then(({ driveCopy }) => driveCopy(resolved.containerId, resolved.from, resolved.to));
            },
            remove: (path: string, opts?: { permanent?: boolean }) => {
                if (capOff(driveCapFor(path))) {
                    return Promise.reject(new Error(driveCapError(path)));
                }
                const { containerId, path: p } = driveContainerAndPath(path);
                return import('./driveApi').then(({ driveRemove }) => driveRemove(containerId, p, opts));
            },
            usage: () => {
                // Usage is always about THIS app's own container (never shared) —
                // no path argument, so only "drive" is ever the relevant gate.
                if (capOff('drive')) {
                    return Promise.reject(new Error('This app has not declared the drive capability.'));
                }
                return import('./driveApi').then(({ driveUsage }) => driveUsage(appId));
            },
            // "This app's container" per the doc comment: usage() is the same
            // restriction (no _shared subscription path) — subscribeDriveChanged
            // is keyed by containerId, and an app's own appId is that container.
            onChanged: (cb: () => void): (() => void) => {
                if (capOff('drive')) return () => {};
                // 🔴 Like approvals.onPending: the unsubscribe this returns
                // cannot cross the postMessage boundary (a handle can't survive
                // it) — the proxy hands the app a best-effort no-op, and the
                // real teardown path is dispose() when the app's session ends.
                // The lazy import means the subscription attaches
                // asynchronously; `disposed` guards against attaching after
                // this app's own returned unsubscribe (or dispose()) already ran.
                let disposed = false;
                void import('./driveApi').then(({ subscribeDriveChanged }) => {
                    if (disposed) return;
                    const unsubscribe = subscribeDriveChanged(appId, () => {
                        try {
                            cb();
                        } catch {
                            // an app callback throwing must not break the notifier
                        }
                    });
                    subscriptions.push(unsubscribe);
                });
                return () => {
                    disposed = true;
                };
            },
            exportTo: (path: string, destAbsolutePath: string) => {
                // Crosses onto the user's REAL disk — same posture as
                // documents.save / files.writeFile: needs fileAccess too, and is
                // refused headless (no window to have consented from).
                if (headless) return Promise.reject(headlessRefusal('drive.exportTo'));
                if (capOff(driveCapFor(path))) {
                    return Promise.reject(new Error(driveCapError(path)));
                }
                if (capOff('fileAccess')) {
                    return Promise.reject(new Error('drive.exportTo also requires the fileAccess capability.'));
                }
                const { containerId, path: p } = driveContainerAndPath(path);
                return import('./driveApi').then(({ driveExportTo }) =>
                    driveExportTo(containerId, p, String(destAbsolutePath ?? '')),
                );
            },
            importFrom: (srcAbsolutePath: string, path: string) => {
                if (headless) return Promise.reject(headlessRefusal('drive.importFrom'));
                if (capOff(driveCapFor(path))) {
                    return Promise.reject(new Error(driveCapError(path)));
                }
                if (capOff('fileAccess')) {
                    return Promise.reject(new Error('drive.importFrom also requires the fileAccess capability.'));
                }
                // Confine the source to a folder this app already picked — the
                // same consent boundary as appInstall.install/preview.launch
                // (isPathInside, never a startsWith prefix — see the note there).
                const abs = String(srcAbsolutePath ?? '').trim();
                const roots = Array.from(pickedRoots);
                if (!roots.some((r) => isPathInside(abs, r))) {
                    return Promise.reject(
                        new Error('drive.importFrom needs a path from files.pickFolder() — pick the source folder first.'),
                    );
                }
                const { containerId, path: p } = driveContainerAndPath(path);
                return import('./driveApi').then(({ driveImportFrom }) => driveImportFrom(containerId, abs, p));
            },
        },

        setVisible: (visible: boolean) => {
            if (visible === appVisible) return;
            const before = effectiveVisible();
            appVisible = visible;
            const after = effectiveVisible();
            if (before !== after) applyEmbeddedVisibility(after);
        },

        setObscured: (obscured: boolean) => {
            if (obscured === appObscured) return;
            const before = effectiveVisible();
            appObscured = obscured;
            const after = effectiveVisible();
            if (before !== after) applyEmbeddedVisibility(after);
        },

        runBackgroundTask: async (taskId: string): Promise<void> => {
            // Wait until the app registers its handler (bounded by the caller's
            // budget, which force-disposes on timeout). An app that never calls
            // background.onTask leaves this pending → the caller times it out.
            await backgroundReady;
            if (!backgroundHandler) {
                throw new Error('The app did not register a background handler.');
            }
            await backgroundHandler(String(taskId ?? ''));
        },

        dispose: () => {
            backgroundHandler = null;
            for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
            dropSubscribers.clear();
            // Stop every live file watcher — its callback target (this iframe)
            // is gone by now, and the Rust watcher would keep running otherwise.
            for (const unsubscribe of watchers.values()) unsubscribe();
            watchers.clear();
            // Forget the folders this app picked — a new session must re-pick
            // (the user's consent was to THIS app instance, not a future one).
            pickedRoots.clear();
            // Kill every persistent PTY this app spawned — otherwise a closed
            // app leaves its codex/claude/dev-server children running headless
            // forever (the app's onData/onExit listeners are gone, so output is
            // lost too). The Rust reader thread cleans up its own registry entry
            // on the child's exit.
            for (const session of liveTerminals.values()) void session.kill();
            liveTerminals.clear();
            // Tear down any embedded web views so they don't float over the app
            // the user switched to (they're native layers above all DOM).
            for (const id of [...embeddedViewIds]) void closeWebview(id);
            embeddedViewIds.clear();
            embeddedLastRects.clear();
            // Unregister this app's global shortcuts — they'd otherwise keep firing
            // into a dead iframe after the app closes.
            for (const accel of [...registeredShortcuts]) void unregisterShortcut(accel);
            registeredShortcuts.clear();
        },
    };
};