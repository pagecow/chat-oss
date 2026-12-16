// The platform API registry — ONE machine-readable description of the whole
// window.chatoss surface, derived from the TRUTH (appBridge.ts's typed
// ChatossBridge interface + its doc comments), not from prose.
//
// WHY THIS EXISTS: an audit of the four prose doc surfaces (docs/architecture.md,
// the Create app's project-context prompt, this repo's own comments, and the
// external .aip authoring guide) found each had drifted from the real bridge —
// documenting a `db.exec(name, sql, params)` shape that didn't exist, a
// `session.onDegenerateOutput` with no host handler, a `webview.close({id})`
// with the wrong arg shape, a `delete_file` tool that exists nowhere, and a
// boards API described as unable to create boards when it can. Because the
// Create agent writes .aip apps FROM those docs, every drift is a defect
// factory. This registry is held against the REAL buildAppBridge() object by
// platformApi.test.ts, in BOTH directions — every entry here resolves to a
// real method, and every real method has an entry here — so it cannot drift
// silently the way prose did.
//
// window.chatoss.platform.apis() returns this verbatim (plain data, structured-
// clone safe) so the API Explorer app can render it without importing
// TypeScript source, and so an AI agent authoring a .aip app can query the
// live surface instead of trusting a doc that might be stale.

import type { AppCapability } from './appManifest';

/** One method on a platform namespace. */
export interface PlatformMethodDoc {
    /** The method name (e.g. "exec"). */
    name: string;
    /** A readable TypeScript-ish signature string, e.g.
     *  "(name: string, sql: string, params?: unknown[]) => Promise<AppDbRow[]>".
     *  For documentation only — not parsed, not a real type. */
    signature: string;
    /** One-line description of what it does. */
    description: string;
    /** Does this method work in a HEADLESS background run (no window)? See
     *  appBridge.ts's headless-guard comment for the working set / refused set;
     *  a namespace whose gate is a `headlessRefusal(...)` throw is `false` here. */
    headless: boolean;
    /** Does CALLING this method ever show the user a runtime approval prompt
     *  (requestApproval / a native dialog)? `false` for declare-only and
     *  allowlist-gated capabilities (the manifest declaration IS the consent —
     *  see docs/native-surfaces-phase0-trust-model.md), even though the
     *  capability itself may show on the INSTALL screen. `true` includes the
     *  "declared prefixes/hosts run silently, everything else prompts"
     *  methods (terminal.exec, http.request, mcp.*) — the prompt is
     *  conditional on what the app declared, not guaranteed on every call. */
    prompts: boolean;
    /** Read-only (false) vs. mutating/side-effecting (true). A subscribe method
     *  (onChanged, onData, …) is read-only: it observes, it doesn't change
     *  anything. */
    mutating: boolean;
    /** Overrides the namespace's `capability` for this ONE method, for the few
     *  namespaces that mix requirements (documents.save also needs fileAccess;
     *  clipboard splits into clipboardRead/clipboardWrite; drive's exportTo/
     *  importFrom also need fileAccess; documents.base64ToBytes needs none).
     *  `null` explicitly means "no capability", overriding a non-null
     *  namespace default. Absent = inherit the namespace's `capability`. */
    capability?: AppCapability | null;
}

/** One window.chatoss.<id> namespace. */
export interface PlatformNamespaceDoc {
    /** The namespace id as it appears on window.chatoss (e.g. "boards"). */
    id: string;
    /** Human title for the API Explorer. */
    title: string;
    /** One-paragraph purpose. */
    purpose: string;
    /** The capability every method here requires by default, or null when the
     *  namespace needs none (read-only metadata, or gated some other way —
     *  e.g. `apps`, whose consent is the manifest's apiExports/apiRequests,
     *  not a capability). Individual methods may override via their own
     *  `capability` field. */
    capability: AppCapability | null;
    methods: PlatformMethodDoc[];
}

/** Shorthand for a method whose `capability` doesn't override the namespace
 *  default — keeps the literal below from repeating `capability: undefined`
 *  on nearly every line. */
const m = (
    name: string,
    signature: string,
    description: string,
    opts: { headless: boolean; prompts: boolean; mutating: boolean; capability?: AppCapability | null },
): PlatformMethodDoc => ({ name, signature, description, ...opts });

// ── The registry ─────────────────────────────────────────────────────────────
// 🔴 Every namespace + method on the REAL buildAppBridge() object must appear
// here, and every entry here must resolve to a real function — enforced both
// ways by platformApi.test.ts. Add a bridge method WITHOUT an entry here (or
// vice versa) and the test fails; that failure IS the fix for the doc-drift
// bug class (see the file header).
export const PLATFORM_API_REGISTRY: PlatformNamespaceDoc[] = [
    {
        id: 'manifest',
        title: 'App manifest',
        purpose: "Read this app's own installed manifest — the same object the install-time approval screen validated.",
        capability: null,
        methods: [m('get', '() => AppManifest', "Return this app's own manifest.", { headless: true, prompts: false, mutating: false })],
    },
    {
        id: 'data',
        title: 'Global Data Store',
        purpose:
            'A shared key→JSON-value store visible to every app. External apps must declare each key (dataStoreRequests) and get it approved; built-ins write freely.',
        capability: null,
        methods: [
            m('get', '(key: string) => unknown', 'Read the current value of a key (undefined if never set).', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('set', '(key: string, value: unknown) => Promise<boolean>', 'Persist a value to SQLite and broadcast it to every window. Resolves false if the key was not declared/approved.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m(
                'publish',
                '(key: string, value: unknown) => Promise<boolean>',
                'EPHEMERAL sibling of set(): notifies this-window subscribers and updates the in-memory cache, but performs NO SQLite write and NO cross-window broadcast. The path for high-frequency streams (agent tokens, progress ticks) — nothing published this way survives a store reload.',
                { headless: true, prompts: false, mutating: true },
            ),
            m('requestSet', '(key: string, value: unknown) => Promise<boolean>', 'Like set(), but always routes through the approval flow (used for keys not pre-declared).', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('onChanged', '(key: string, callback: (value: unknown) => void) => void', 'Subscribe to a key changing. Lives until the app closes.', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
        ],
    },
    {
        id: 'scopedData',
        title: 'App-scoped data',
        purpose: "Per-app private key→JSON-value storage, never shared with other apps and never approval-gated.",
        capability: null,
        methods: [
            m('get', '(key: string) => unknown', 'Read a scoped value.', { headless: true, prompts: false, mutating: false }),
            m('set', '(key: string, value: unknown) => Promise<void>', 'Write a scoped value.', { headless: true, prompts: false, mutating: true }),
            m('delete', '(key: string) => Promise<void>', 'Delete a scoped value.', { headless: true, prompts: false, mutating: true }),
            m('list', '() => string[]', 'List the bare keys currently stored for this app.', { headless: true, prompts: false, mutating: false }),
            m('keys', '() => string[]', 'Alias for list().', { headless: true, prompts: false, mutating: false }),
        ],
    },
    {
        id: 'tools',
        title: 'Global Tools Store',
        purpose: 'Register a tool other apps’ agent chats can call while this app is open. External apps must declare each tool name and get it approved.',
        capability: null,
        methods: [
            m(
                'register',
                '(def: ToolDefinition, handler?: (args: unknown) => unknown) => Promise<boolean>',
                'Register a pre-declared/approved tool globally, with an optional handler that answers calls from other apps’ agents. Refuses in a headless run (the session would die within the run budget).',
                { headless: false, prompts: false, mutating: true },
            ),
            m(
                'requestRegister',
                '(def: ToolDefinition, handler?: (args: unknown) => unknown) => Promise<boolean>',
                'Like register(), but always routes through the approval flow. Also refuses headless.',
                { headless: false, prompts: true, mutating: true },
            ),
            m('list', '() => ToolDefinition[]', 'List every globally registered tool.', { headless: true, prompts: false, mutating: false }),
        ],
    },
    {
        id: 'scopedTools',
        title: 'App-scoped tools',
        purpose: "Tools private to this app's own chat turns — never enter the global registry other apps see.",
        capability: null,
        methods: [
            m('register', '(def: ToolDefinition) => void', "Register a tool for this app's own runTurn() calls only.", {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('list', '() => ToolDefinition[]', "List this app's own scoped tools.", { headless: true, prompts: false, mutating: false }),
        ],
    },
    {
        id: 'chat',
        title: 'AI Chat API',
        purpose: "Invoke ChatOSS's built-in AI models to generate text and call tools.",
        capability: 'chatApi',
        methods: [
            m('listModels', '() => Promise<ModelChoice[]>', 'List model choices visible to apps (no credentials exposed).', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('getDefaultModel', '() => Promise<string>', 'Read the app-wide default model used when runTurn omits `model`.', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m(
                'runTurn',
                '(options: { messages, model?, tools?, onToken?, onThinking?, onToolCall?, onToolProgress?, signal?, think?, effort? }) => Promise<unknown>',
                "Run one chat turn (optionally streaming + tool-calling). External apps' turns see ONLY their own scoped tools, never global/MCP tools.",
                { headless: true, prompts: false, mutating: false },
            ),
        ],
    },
    {
        id: 'web',
        title: 'Web search + fetch',
        purpose: 'Search the live web and fetch page contents. Requires a signed-in Ollama account or a paid ChatOSS plan to actually be available.',
        capability: 'webSearch',
        methods: [
            m('search', '(query: string, maxResults?: number) => Promise<unknown>', 'Search the live web; returns [{ title, url, content }].', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('fetch', '(url: string) => Promise<unknown>', "Fetch one page's readable text by URL.", { headless: true, prompts: false, mutating: false }),
        ],
    },
    {
        id: 'webview',
        title: 'Web-content windows',
        purpose:
            'Open or embed a REAL web view, restricted at the OS level to the manifest’s webviewAllowlist — the basis for in-app browser tabs. Refused headless (a native view has nowhere to float).',
        capability: 'webview',
        methods: [
            m('open', '(opts: { url, title?, width?, height? }) => Promise<{ id: string }>', 'Open a real top-level window locked to the allowlist.', {
                headless: false,
                prompts: false,
                mutating: true,
            }),
            m('close', '(id: string) => Promise<void>', 'Close a window from open() or a view from embed().', { headless: false, prompts: false, mutating: true }),
            m(
                'embed',
                '(opts: { url, rect: {x,y,width,height} }) => Promise<{ id: string }>',
                "Embed a real web view inside the app's own window at a rect (app-viewport CSS px).",
                { headless: false, prompts: false, mutating: true },
            ),
            m('setBounds', '(opts: { id, rect }) => Promise<void>', 'Move/resize an embedded view.', { headless: false, prompts: false, mutating: true }),
            m('navigate', '(opts: { id, url }) => Promise<void>', 'Navigate an embedded view (rejects if off-allowlist).', {
                headless: false,
                prompts: false,
                mutating: true,
            }),
            m('on', '(id: string, callback: (event: { url, loading }) => void) => void', "Subscribe to an embedded view's load events.", {
                headless: false,
                prompts: false,
                mutating: false,
            }),
            m('goBack', '(id: string) => Promise<void>', 'Browser-back on an embedded view.', { headless: false, prompts: false, mutating: true }),
            m('goForward', '(id: string) => Promise<void>', 'Browser-forward on an embedded view.', { headless: false, prompts: false, mutating: true }),
            m('reload', '(id: string) => Promise<void>', 'Reload an embedded view.', { headless: false, prompts: false, mutating: true }),
        ],
    },
    {
        id: 'notifications',
        title: 'OS notifications',
        purpose: 'Post a native OS notification banner.',
        capability: 'notifications',
        methods: [
            m('send', '(opts: { title: string; body?: string }) => Promise<boolean>', 'Post a notification. First use prompts for external apps.', {
                headless: true,
                prompts: true,
                mutating: true,
            }),
        ],
    },
    {
        id: 'clipboard',
        title: 'System clipboard',
        purpose: 'Read and write the system clipboard. Read and write are separate capabilities so an app can copy out without being able to read what was last copied.',
        capability: null,
        methods: [
            m('readText', '() => Promise<string | null>', 'Read the clipboard text. Refused headless (silently reading the clipboard on a schedule is a spyware vector).', {
                headless: false,
                prompts: false,
                mutating: false,
                capability: 'clipboardRead',
            }),
            m('writeText', '(text: string) => Promise<boolean>', 'Write text to the clipboard.', {
                headless: true,
                prompts: false,
                mutating: true,
                capability: 'clipboardWrite',
            }),
        ],
    },
    {
        id: 'http',
        title: 'Host HTTP',
        purpose: 'Make an HTTP request (no CORS) to a manifest-declared host, or any host with a per-request approval. A Rust SSRF guard blocks private/loopback/metadata addresses regardless.',
        capability: 'hostHttp',
        methods: [
            m(
                'request',
                '(opts: { url, method?, headers?, body? }) => Promise<{ status, headers, body }>',
                'Declared-allowlist hosts run silently; an undeclared host prompts per request (refused outright headless, since there is no window to ask).',
                { headless: true, prompts: true, mutating: true },
            ),
        ],
    },
    {
        id: 'shortcuts',
        title: 'Global keyboard shortcuts',
        purpose: 'Register a system-wide keyboard shortcut from the manifest’s declared `shortcuts` list — fires even when the app is unfocused. Refused headless (a hotkey pointed at a dying session is pointless).',
        capability: 'globalShortcut',
        methods: [
            m('register', '(accelerator: string, callback: () => void) => Promise<boolean>', 'Register a declared accelerator. First registration of each prompts.', {
                headless: false,
                prompts: true,
                mutating: true,
            }),
            m('unregister', '(accelerator: string) => Promise<void>', 'Unregister a shortcut this app registered.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
        ],
    },
    {
        id: 'openExternal',
        title: 'Open external links',
        purpose: 'Hand a URL to the default browser (allowlisted hosts) or mail client (mailto:). Refused headless (popping the user’s browser from an invisible run is hijack-adjacent).',
        capability: 'openExternal',
        methods: [
            m('open', '(url: string) => Promise<void>', 'Open a URL externally.', { headless: false, prompts: false, mutating: true }),
        ],
    },
    {
        id: 'background',
        title: 'Background tasks',
        purpose: 'Register the single handler the runtime invokes when one of the app’s declared `backgroundTasks` fires, even while its window is closed.',
        capability: 'background',
        methods: [
            m('onTask', '(callback: (taskId: string) => void | Promise<void>) => void', 'Register the one handler for every declared background task.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m(
                'isHeadlessRun',
                '() => boolean',
                'True inside a headless background run. NOT capability-gated (harmless mount info); use it to gate load-time side effects.',
                { headless: true, prompts: false, mutating: false, capability: null },
            ),
        ],
    },
    {
        id: 'terminal',
        title: 'Terminal',
        purpose:
            'Full local-machine terminal access: run one-off commands or spawn persistent interactive PTY sessions (including coding-agent CLIs). In headless runs, only manifest-DECLARED command prefixes may run — anything else is refused outright (no window to prompt in).',
        capability: 'terminal',
        methods: [
            m('requestSession', '(opts: { justification: string }) => Promise<unknown>', 'Ask for a terminal session with a stated justification. Refused headless.', {
                headless: false,
                prompts: true,
                mutating: true,
            }),
            m('exec', '(command: string, opts?: { cwd?, timeoutMs?, signal? }) => Promise<unknown>', 'Run one command and collect its output.', {
                headless: true,
                prompts: true,
                mutating: true,
            }),
            m('spawn', '(cmd: string, opts?: { args?, cwd?, cols?, rows? }) => Promise<string | null>', 'Spawn a persistent interactive PTY session; returns its id.', {
                headless: true,
                prompts: true,
                mutating: true,
            }),
            m(
                'spawnCodingAgent',
                "(agent: 'claude' | 'codex', opts?: { permissionMode?, model?, cwd?, cols?, rows?, extraArgs? }) => Promise<string | null>",
                'Spawn a coding-agent CLI with the correct auto-approval flags so it never stalls waiting for an edit-approval prompt.',
                { headless: true, prompts: true, mutating: true },
            ),
            m('write', '(id: string, data: string) => Promise<void>', "Write raw bytes to a session's stdin.", { headless: true, prompts: false, mutating: true }),
            m('key', '(id: string, name: string) => Promise<void>', 'Send one semantic keypress as an isolated read (TUI-safe).', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('paste', '(id: string, text: string) => Promise<boolean>', 'Paste text as content, bracketed when the child supports it.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('modes', "(id: string) => Promise<{ bracketedPaste: boolean }>", "Read the child's observed terminal modes.", {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('resize', '(id: string, cols: number, rows: number) => Promise<void>', "Resize a session's PTY.", { headless: true, prompts: false, mutating: true }),
            m('kill', '(id: string) => Promise<void>', 'Kill a session and clean up.', { headless: true, prompts: false, mutating: true }),
            m('onData', '(id: string, callback: (chunk: string, seq: number) => void) => void', "Subscribe to a session's output chunks.", {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('onExit', '(id: string, callback: (code: number | null) => void) => void', "Subscribe to a session's exit event.", {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('getOutput', '(id: string, opts?: { since?: number }) => string', 'Read accumulated output (up to ~64KB), optionally only what arrived after a sequence number.', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('getScreen', '(id: string) => Promise<ScreenSnapshot>', 'The current VISIBLE screen (ANSI-interpreted) + cursor.', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('getCursor', '(id: string) => Promise<{ x: number; y: number }>', 'Just the cursor position.', { headless: true, prompts: false, mutating: false }),
            m(
                'isWaitingForInput',
                "(id: string) => Promise<boolean | 'unsupported'>",
                "The \"is the agent's turn done\" signal, observed from the PTY's foreground process group. 'unsupported' on platforms where the query isn't implemented (Windows today) — callers must NOT read that as either boolean.",
                { headless: true, prompts: false, mutating: false },
            ),
            m('onStateChange', '(id: string, callback: (state: TerminalState) => void) => void', 'Subscribe to busy/waiting state changes.', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m(
                'onDegenerateOutput',
                "(id: string, callback: (info: { pattern, count, kind }) => void) => void",
                'Subscribe to detected repeated-token/incoherent output loops (the chat-stream detector, applied to the PTY).',
                { headless: true, prompts: false, mutating: false },
            ),
            m('getDegenerateInfo', "(id: string) => Promise<{ pattern, count, kind } | null>", 'One-shot read of the last detected degenerate episode.', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('answerPrompt', '(id: string, optionIndex: number) => Promise<string | null>', 'Detect and answer a live multiple-choice terminal prompt.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('listSessions', '() => Promise<unknown[]>', 'All sessions this app spawned, newest first, live or from a previous run.', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('attachSession', '(id: string) => Promise<unknown | null>', 'Metadata + the full persisted output history for one session.', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('reattachSession', '(id: string) => Promise<unknown | null>', 'Turn a still-running session back into a live handle.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('killSession', '(id: string) => Promise<void>', 'Kill the live process (if any) and delete the persisted record.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
        ],
    },
    {
        id: 'approvals',
        title: 'Pending-approval observability',
        purpose: "Read-only window into THIS app's own unanswered approval prompts, so it can show \"waiting for your approval\" instead of timing out silently. No capability, no prompt.",
        capability: null,
        methods: [
            m(
                'pending',
                '() => Array<{ id, appId, appName, capability, scope?, what, why, since }>',
                "List this app's own pending approval prompts.",
                { headless: true, prompts: false, mutating: false },
            ),
            m('onPending', '(cb: () => void) => () => void', "Subscribe to this app's pending-prompt queue changing.", {
                headless: true,
                prompts: false,
                mutating: false,
            }),
        ],
    },
    {
        id: 'files',
        title: 'File API (the user’s real disk)',
        purpose:
            "Native-dialog file access confined to folders the user explicitly picked. This is the user's OWN disk — see docs/drive-design.md §1 for how this differs from `drive` (ChatOSS-managed storage). Dialogs and drops are refused headless (no window to prompt from); reads/writes/list/search/watch work headless ONLY when roots were already picked in a prior visible run.",
        capability: 'fileAccess',
        methods: [
            m('onDrop', '(callback: (files: DroppedFile[]) => void) => () => void', 'Subscribe to files dragged onto the app window.', {
                headless: false,
                prompts: false,
                mutating: false,
                capability: 'fileDrop',
            }),
            m('openDialog', '(opts?: { filters?, multiple? }) => Promise<unknown>', 'Show the native open-file dialog.', {
                headless: false,
                prompts: true,
                mutating: true,
            }),
            m('saveDialog', '(opts?: { filters?, defaultPath? }) => Promise<unknown>', 'Show the native save-file dialog.', {
                headless: false,
                prompts: true,
                mutating: true,
            }),
            m('readFile', '(path: string, opts?: { binary?: boolean }) => Promise<string>', 'Read a file (base64 when binary).', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m(
                'writeFile',
                '(path: string, contents: string | ArrayBuffer | Uint8Array | Blob) => Promise<void>',
                'Write a file.',
                { headless: true, prompts: false, mutating: true },
            ),
            m('pickFolder', '() => Promise<unknown>', 'Show the native folder picker; the chosen folder becomes a confinement root.', {
                headless: false,
                prompts: true,
                mutating: true,
            }),
            m('listDir', '(path: string) => Promise<DirEntry[]>', 'List one directory level inside a picked root.', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('search', '(query: string, opts?: AppSearchOptions) => Promise<AppSearchResult>', 'Search text files under the picked roots (native, no shell).', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('watch', '(path: string, cb: (events: WatchEvent[]) => void, id: string) => void', 'Watch a path (recursive) for changes, keyed by a caller-chosen id.', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('unwatch', '(id: string) => void', 'Stop a watcher started with watch().', { headless: true, prompts: false, mutating: true }),
        ],
    },
    {
        id: 'documents',
        title: 'Document generation',
        purpose:
            'Generate a real PDF/DOCX/XLSX/PPTX/JPG/PNG file — the OS bundles the generators, no vendored library needed. Pure computation (no machine/network access), so declare-only.',
        capability: 'documents',
        methods: [
            m('generate', "(options: { type, content }) => Promise<{ bytesB64, ext, mimeType }>", 'Build document bytes (base64). Works headless — no window dependency.', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m(
                'save',
                '(options: { type, content, defaultPath? }) => Promise<string | null>',
                'Convenience: generate() + the native save dialog + writeFile in one call.',
                { headless: false, prompts: true, mutating: true, capability: 'fileAccess' },
            ),
            m('base64ToBytes', '(b64: string) => Uint8Array', 'Decode a base64 string to bytes, ready for files.writeFile. No capability check at all.', {
                headless: true,
                prompts: false,
                mutating: false,
                capability: null,
            }),
        ],
    },
    {
        id: 'boards',
        title: 'Kanban boards',
        purpose: "Read the user's Kanban boards and create/move/update/delete their boards, cards, and columns — the same store the Kanban section uses. Declare-only; works headless.",
        capability: 'boards',
        methods: [
            m('list', '() => Promise<BoardSummary[]>', "List the user's boards (id + name only).", { headless: true, prompts: false, mutating: false }),
            m('get', '(id: string) => Promise<Board>', 'Read one board in full (columns, cards, subtasks, labels, comments, attachments).', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('createBoard', '(name?: string, folderId?: string | null) => Promise<string>', 'Create a new board; returns its id.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('toolDefs', '() => Promise<BoardToolDef[]>', 'The canonical id-based Kanban tool schemas to advertise to a model, so an app never hand-writes them (and never ships a set missing delete_column).', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('deleteBoard', '(boardId: string) => Promise<void>', 'Delete a board and everything in it.', { headless: true, prompts: false, mutating: true }),
            m('moveCard', '(boardId, cardId, toColumnId, toIndex?) => Promise<void>', 'Move a card to a different column.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('updateCard', "(boardId, cardId, fields: { title?, description?, done? }) => Promise<void>", "Update a card's title/description/done flag.", {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('createCard', "(boardId, fields: { title, description?, columnId }) => Promise<string>", 'Create a new card; returns its id.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('createColumn', "(boardId, fields: { name }) => Promise<string>", 'Create a new column; returns its id.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('deleteCard', '(boardId, cardId) => Promise<void>', 'Delete a card.', { headless: true, prompts: false, mutating: true }),
            m('renameColumn', '(boardId, columnId, name) => Promise<void>', 'Rename a column.', { headless: true, prompts: false, mutating: true }),
            m('deleteColumn', '(boardId, columnId) => Promise<void>', 'Delete a column and every card in it.', { headless: true, prompts: false, mutating: true }),
            m('reorderColumns', '(boardId, orderedColumnIds: string[]) => Promise<void>', "Reorder a board's columns (must list every column id).", {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('addSubtask', '(boardId, cardId, title) => Promise<string>', "Add a checklist subtask; returns its id.", {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('updateSubtask', "(boardId, cardId, subtaskId, fields: { title?, completed? }) => Promise<void>", 'Update a subtask.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('deleteSubtask', '(boardId, cardId, subtaskId) => Promise<void>', 'Remove a subtask.', { headless: true, prompts: false, mutating: true }),
            m('createLabel', '(boardId, name) => Promise<string>', 'Create a board-level label; returns its id.', { headless: true, prompts: false, mutating: true }),
            m('renameLabel', '(boardId, labelId, name) => Promise<void>', 'Rename a label.', { headless: true, prompts: false, mutating: true }),
            m('deleteLabel', '(boardId, labelId) => Promise<void>', 'Delete a label and remove it from every card.', { headless: true, prompts: false, mutating: true }),
            m('addLabelOption', '(boardId, labelId, name, color?) => Promise<string>', 'Add a selectable option to a label; returns its id.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('updateLabelOption', "(boardId, labelId, optionId, fields: { name?, color? }) => Promise<void>", 'Rename/recolor a label option.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('deleteLabelOption', '(boardId, labelId, optionId) => Promise<void>', 'Delete one label option.', { headless: true, prompts: false, mutating: true }),
            m('setCardLabel', '(boardId, cardId, labelId, optionId) => Promise<void>', "Set a card's value for a label.", { headless: true, prompts: false, mutating: true }),
            m('clearCardLabel', '(boardId, cardId, labelId) => Promise<void>', "Clear a card's value for a label.", { headless: true, prompts: false, mutating: true }),
            m('addComment', "(boardId, cardId, text, author?) => Promise<string>", 'Post a comment; returns its id.', { headless: true, prompts: false, mutating: true }),
            m('updateComment', '(boardId, cardId, commentId, text) => Promise<void>', "Edit a comment's text.", { headless: true, prompts: false, mutating: true }),
            m('deleteComment', '(boardId, cardId, commentId) => Promise<void>', 'Delete a comment.', { headless: true, prompts: false, mutating: true }),
            m('addAttachment', "(boardId, cardId, attachment: { name, dataUrl }) => Promise<string>", 'Attach a file to a card; returns its id.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('removeAttachment', '(boardId, cardId, attachmentId) => Promise<void>', 'Remove an attachment.', { headless: true, prompts: false, mutating: true }),
        ],
    },
    {
        id: 'db',
        title: 'Private SQLite database',
        purpose:
            "The app's own SQLite databases, one file per name under app-dbs/<appId>/ — no other app can open them. Declare-only; works headless. FLAT shape (name, sql, params) is the real surface; open() returns a handle the PROXY builds client-side on top of it.",
        capability: 'sqlite',
        methods: [
            m('open', '(name: string) => Promise<string | null>', 'Open (or create) a database by name; returns the sanitized name.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('exec', '(name: string, sql: string, params?: unknown[]) => Promise<number>', 'Run DDL/DML; returns the affected row count.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('query', '(name: string, sql: string, params?: unknown[]) => Promise<AppDbRow[]>', 'Run a SELECT; returns rows keyed by column name.', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('close', '(name: string) => Promise<void>', 'Drop the cached connection (the file persists).', { headless: true, prompts: false, mutating: true }),
        ],
    },
    {
        id: 'appInstall',
        title: 'Install apps into ChatOSS',
        purpose: 'Package a picked folder into a .aip and install it (the Create app’s publish loop). Prompt-gated, NEVER auto-allowed even for a trusted app. Refused headless.',
        capability: 'appInstall',
        methods: [
            m('install', '(folderPath: string) => Promise<{ install: unknown; fileName: string }>', 'Package + install the folder (must be inside a picked root).', {
                headless: false,
                prompts: true,
                mutating: true,
            }),
        ],
    },
    {
        id: 'preview',
        title: 'Live app previews',
        purpose: 'Mount a sandboxed live preview of a picked app folder, with the full bridge injected. launch() is refused headless (there is no host overlay to mount into).',
        capability: 'preview',
        methods: [
            m('launch', '(folderPath: string) => Promise<{ id: string } | null>', 'Mount a preview overlay for the folder (must be inside a picked root).', {
                headless: false,
                prompts: true,
                mutating: true,
            }),
            m('reload', '(id: string) => Promise<void>', 'Re-read the folder and re-launch the frame.', { headless: true, prompts: false, mutating: true }),
            m('close', '(id: string) => Promise<void>', 'Close the preview overlay.', { headless: true, prompts: false, mutating: true }),
        ],
    },
    {
        id: 'proposeTask',
        title: 'Propose follow-up tasks',
        purpose: 'Suggest a follow-up task as a dismissible Start chip in the host UI — inert until the user clicks Start. Declare-only.',
        capability: 'proposeTask',
        methods: [
            m(
                'propose',
                '(opts: { title, description, projectRoot?, boardId?, worktree? }) => Promise<{ id: string }>',
                'Post a Start chip proposing a follow-up task.',
                { headless: true, prompts: false, mutating: true },
            ),
        ],
    },
    {
        id: 'process',
        title: 'Pipe-based subprocesses',
        purpose: 'Spawn a command with piped stdin/stdout/stderr — NO PTY, the pipe-based sibling of terminal.spawn for MCP stdio servers and subprocess protocols. Rides the `terminal` capability (same per-prefix approval).',
        capability: 'terminal',
        methods: [
            m('spawn', '(cmd: string, opts?: { args?, cwd?, env? }) => Promise<string | null>', 'Spawn a piped subprocess; returns its id.', {
                headless: true,
                prompts: true,
                mutating: true,
            }),
            m('write', '(id: string, data: string) => Promise<void>', "Write raw bytes to a session's stdin.", { headless: true, prompts: false, mutating: true }),
            m('kill', '(id: string) => Promise<void>', 'Kill a session and clean up.', { headless: true, prompts: false, mutating: true }),
            m('onData', '(id: string, callback: (chunk: string) => void) => void', "Subscribe to a session's stdout chunks.", {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('onStderr', '(id: string, callback: (chunk: string) => void) => void', "Subscribe to a session's stderr chunks.", {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('onExit', '(id: string, callback: (code: number | null) => void) => void', "Subscribe to a session's exit event.", {
                headless: true,
                prompts: false,
                mutating: false,
            }),
        ],
    },
    {
        id: 'secrets',
        title: 'Keychain secrets',
        purpose: "Store/read the app's OWN secrets in the OS keychain, per-app namespaced by the host — never readable by other apps, never touches SQLite/localStorage. Declare-only.",
        capability: 'secrets',
        methods: [
            m('set', '(name: string, value: string) => Promise<void>', 'Store a secret under a name (overwrites).', { headless: true, prompts: false, mutating: true }),
            m('get', '(name: string) => Promise<string>', 'Read a secret back (rejects if unset).', { headless: true, prompts: false, mutating: false }),
            m('delete', '(name: string) => Promise<void>', 'Delete a secret (idempotent).', { headless: true, prompts: false, mutating: true }),
            m('list', '() => Promise<string[]>', 'List the names this app has stored (never values).', { headless: true, prompts: false, mutating: false }),
        ],
    },
    {
        id: 'mcp',
        title: 'MCP client',
        purpose: 'Be an MCP client on the OS substrate — the same Rust transports the built-in Connect app uses. httpRequest prompts per server host; stdioStart prompts per command prefix, like terminal.',
        capability: 'mcp',
        methods: [
            m(
                'httpRequest',
                '(opts: { url, body, headers?, timeoutMs? }) => Promise<{ status, contentType, body, sessionId }>',
                'Proxy one Streamable-HTTP JSON-RPC POST to an MCP server.',
                { headless: true, prompts: true, mutating: true },
            ),
            m('stdioStart', '(opts: { command, args?, env? }) => Promise<string | null>', 'Spawn a stdio MCP server process; returns its session id.', {
                headless: true,
                prompts: true,
                mutating: true,
            }),
            m('stdioRequest', '(session, payload, requestId, timeoutMs?) => Promise<string>', 'Write one JSON-RPC request and wait for its matching response.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('stdioNotify', '(session, payload) => Promise<void>', 'Write one JSON-RPC notification (no response expected).', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('stdioStop', '(session) => Promise<void>', 'Stop a stdio MCP server session.', { headless: true, prompts: false, mutating: true }),
        ],
    },
    {
        id: 'apps',
        title: 'App-to-app API',
        purpose:
            'Export functions for other apps to call, call other apps’ exported functions, and discover every app-to-app surface on the OS. Consent is the manifest’s apiExports/apiRequests (approved at install) — not a capability.',
        capability: null,
        methods: [
            m(
                'registerApi',
                '(name: string, handler: (args: unknown) => unknown | Promise<unknown>) => Promise<void>',
                'Register the implementation for a declared apiExports entry.',
                { headless: true, prompts: false, mutating: true },
            ),
            m(
                'call',
                '(appId: string, method: string, args?: unknown, opts?: { timeoutMs?: number }) => Promise<unknown>',
                'Call another app’s exported API (the caller’s apiRequests must permit it). The target answers even when closed — the host boots it headless.',
                { headless: true, prompts: false, mutating: true },
            ),
            m(
                'listApis',
                '() => Promise<AppApiListing[]>',
                'Every app-to-app API surface the OS currently has (built-in services + installed apps), with exports/requests and live-session status. Read-only, no capability required.',
                { headless: true, prompts: false, mutating: false, capability: null },
            ),
        ],
    },
    {
        id: 'platform',
        title: 'Platform metadata',
        purpose:
            'Read-only OS metadata: the host platform (for shell-quoting decisions) and this very registry. No capability required — API discovery must be available to any app.',
        capability: null,
        methods: [
            m(
                'info',
                "() => Promise<{ name: string; version: string; os: 'macos'|'windows'|'linux'; arch?: string; osVersion?: string }>",
                'ChatOSS name/version + the REAL host OS (resolved host-side, not sniffed from this app’s own sandboxed iframe).',
                { headless: true, prompts: false, mutating: false },
            ),
            m('apis', '() => Promise<PlatformNamespaceDoc[]>', 'This registry, as plain structured-clone-safe data.', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
        ],
    },
    {
        id: 'drive',
        title: 'Drive (ChatOSS-managed storage)',
        purpose:
            'A real, per-app directory tree the OS owns — not the user’s disk (that’s `files`). Backup-eligible, browsable by the user in the built-in Files app. See docs/drive-design.md. `drive` (declare-only) covers this app’s own container; a `_shared/…` path additionally requires the prompt-gated `driveShared`. Reads/writes work headless; exportTo/importFrom cross onto the user’s real disk, need `fileAccess` too, and are refused headless.',
        capability: 'drive',
        methods: [
            m('list', "(path?: string) => Promise<DriveEntry[]>", "List one directory level ('' = container root).", {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('stat', '(path: string) => Promise<DriveEntry | null>', 'Stat one entry, or null if absent.', { headless: true, prompts: false, mutating: false }),
            m('readFile', '(path: string, opts?: { binary?: boolean }) => Promise<string>', 'Read a file (base64 when binary).', {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m(
                'writeFile',
                '(path: string, contents: string, opts?: { binary?, mime? }) => Promise<{ path, size, sha256 }>',
                'Write a file (creating parent directories); contents is a plain string (base64 when binary) — unlike files.writeFile, NOT an ArrayBuffer/Uint8Array/Blob. sha256 is the backup change-detection key.',
                { headless: true, prompts: false, mutating: true },
            ),
            m('mkdir', '(path: string) => Promise<{ path: string }>', 'Create a directory (and its parents).', { headless: true, prompts: false, mutating: true }),
            m('move', '(from: string, to: string) => Promise<{ path: string }>', 'Move/rename an entry.', { headless: true, prompts: false, mutating: true }),
            m('copy', '(from: string, to: string) => Promise<{ path: string }>', 'Copy an entry.', { headless: true, prompts: false, mutating: true }),
            m('remove', '(path: string, opts?: { permanent?: boolean }) => Promise<{ removed: number }>', 'Soft-delete into .trash/ by default.', {
                headless: true,
                prompts: false,
                mutating: true,
            }),
            m('usage', "() => Promise<{ bytes: number; files: number; quotaBytes: number | null }>", "This app's own container usage.", {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m('onChanged', '(cb: () => void) => () => void', "Subscribe to changes in this app's own container (never `_shared`).", {
                headless: true,
                prompts: false,
                mutating: false,
            }),
            m(
                'exportTo',
                '(path: string, destAbsolutePath: string) => Promise<{ bytes: number }>',
                'Copy a drive file OUT to a real path on the user’s disk (a save-as). Also requires `fileAccess`.',
                { headless: false, prompts: false, mutating: true, capability: 'fileAccess' },
            ),
            m(
                'importFrom',
                '(srcAbsolutePath: string, path: string) => Promise<{ path: string; size: number }>',
                'Copy a real file IN from a folder this app already picked. Also requires `fileAccess`.',
                { headless: false, prompts: false, mutating: true, capability: 'fileAccess' },
            ),
        ],
    },
];
