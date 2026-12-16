# ChatOSS OS Architecture — v2

> This document is the single source of truth for the ChatOSS operating-system
> layer. It codifies the contracts between the OS and the apps that run on it.
> AGENTS.md's "Architecture map" and ".aip app architecture" sections summarize
> this; the full lives here. Every card on the project board implements against
> this spec.

## 1. The mental model

ChatOSS is an **operating system**. The dock is its taskbar. Each dock item is
an **app**. The OS provides a set of global services that any app can consume,
and a sandbox in which an app's own code runs.

There are two kinds of app:

- **Built-in apps** — the apps that ship inside ChatOSS (Code, Kanban, Chat,
  Models, Connect, Auto, Apps, Docs). They are permanent, pre-trusted, and
  contribute to the global stores **without prompting the user**.
- **External apps** — apps installed from outside (a dropped `.aip` file, or a
  future app store). They are **not** pre-trusted. Every capability they want
  triggers an **approval prompt** that cites the `what` and `why` from the app's
  manifest. The user can allow once, allow always, or deny.

The line between them is the `builtIn` flag in the app manifest.

## 2. The global stores

### 2.1 Global Data Store (`lib/globalDataStore.ts`)

Shared public state, keyed by namespace, readable by **all** apps.

- **Read** — any app may `get(key)` any value. The store is public.
- **Write** — built-in apps call `set(key, value, appId)` directly (pre-approved).
  External apps call `requestSet(key, value, appId, justification)` which
  surfaces an approval prompt citing the app's manifest
  `dataStoreRequests: [{ key, what, why }]`.
- **Persistence** — SQLite domain `global_data`. Each row carries ownership
  metadata: which app wrote it, when, and who approved it.
- **Subscription** — React hook `useGlobalData()` re-renders on any change.

### 2.2 Global Tools Store (`lib/globalToolsStore.ts`)

A registry of tool/function-call definitions (Ollama `ToolDefinition` shape)
available to **every** AI chat call across all apps.

- **Register** — built-in apps call `registerTool(def, appId)` (auto-approved).
  External apps call `requestRegisterTool(def, appId, justification)` (prompt
  citing manifest `toolsStoreRequests: [{ toolName, description, why }]`) —
  over the bridge, `tools.register(def, handler)` also attaches the handler.
- **Execution (the live half)** — definitions persist; **executors live only
  while the owning app's session is open**: the bridge registers the app's
  handler via `registerToolExecutor(appId, name, exec)` on approval, the
  runtime detaches executors on close (`unregisterToolExecutors`), and
  uninstall removes the definitions too. Engines dispatch through
  `executeAppToolCall(name, argsJson)` — a call whose app is closed returns an
  honest "that app isn't open" error to the model, never silence.
- **Unregister** — `unregisterTool(appId)` removes everything an app contributed.
- **Read** — `getGlobalTools() → ToolDefinition[]` (everything), and
  `appToolDefinitions()` (installed-app contributions only, `approvedBy:
  'user'`) — the list the built-in engines advertise alongside
  `mcpToolDefinitions()` (Connect's `approvedBy: 'builtin'` sync, advertised
  separately to avoid double-listing).
- **Persistence** — SQLite domain `global_tools` (approved set + per-app grants).
- **Subscription** — React hook `useGlobalTools()`.

MCP tools and app tools are two contributors to one store; engines advertise
`mcpToolDefinitions()` + `appToolDefinitions()` and dispatch via
`executeMcpToolCall` / `executeAppToolCall` respectively.

### 2.3 Global AI Chat API (`lib/chatApi.ts`)

A stable, globally callable API that `.aip` apps use to invoke the ChatOSS
chat/tool-call/agent engine:

```
chatApi.runTurn({
  messages,       // ChatTurn[]
  model?,         // optional model name; defaults to the current ChatOSS model
  tools?,         // app-scoped tool defs (merged with global tools for this call only)
  onToken?,       // streaming callback (content)
  onToolCall?,    // callback when the model invokes a tool
  signal?,        // AbortSignal
}) → streaming result
```

Wraps the existing streaming logic in `lib/ollama.ts` (`streamChat`) and the
tool-loop pattern in `useKanbanChat`/`useConnectChat`, but exposed as a clean
public surface not coupled to any specific app's engine. Advertises Global
Tools Store tools automatically (merged with any app-scoped tools the caller
passes). Exposed via the bridge as `window.chatoss.chat.runTurn`.

### 2.4 Global Terminal API (`lib/terminalApi.ts`)

Request user-approved access to the local PC terminal. Reuses the existing PTY
bridge (`lib/pty.ts`).

- `terminalApi.requestSession({ appId, justification })` → approval prompt
  (built-ins pre-approved; external apps prompted citing manifest capability
  `terminal`). On approval, returns a session handle with `write`, `resize`,
  `kill`, and an `onOutput` event.
- `terminalApi.exec(command, opts)` — one-shot captured run (wraps `agentExec`).
- `terminalApi.spawnTerminalSession(command, params, opts)` — persistent
  interactive PTY (wraps the Rust `AppPtyRegistry`). Output streams live via
  `onData`, stdin flows in via `write`, and the app can `resize`/`kill` it.
  Multiple sessions run concurrently; each is killed on the app's dispose.
- **Persistent sessions (survive window close + app restart).** Every spawned
  session — `ptySpawn` login shells AND `terminal.spawn` app commands — records
  `{id, command, cwd, appId, kind, label, createdAt, lastActiveAt, exitCode}` in
  SQLite (`terminal_sessions`) and appends its output to a per-session disk log
  (`blobs/terminal-<session-id>`, capped at the newest ~128 chunks / ~1MB;
  `terminal_output` chunk rows are emptied to disk by a one-time boot migration)
  in `src-tauri/src/db.rs`. Window
  close no longer kills PTYs (`main.rs` — the app process keeps running on
  macOS, and the Dock icon reopens a window via `RunEvent::Reopen`); a real
  quit (⌘Q) still tears down, and startup marks those sessions interrupted.
  - `terminalApi.listTerminalSessions()` — all sessions, newest first, with a
    `live` flag (derived from the in-memory registries, never stored).
  - `terminalApi.attachTerminalSession(id)` — metadata + full output history
    (base64). `live: true` = still running this run (re-stream by subscribing
    to the session's event channel); `live: false` = previous-run history.
  - `terminalApi.killTerminalSession(id)` — kill the live process (if any) and
    delete the persisted record.
  - `terminalApi.reattachTerminalSession(id)` — turns an id back into an
    `AppTerminalSession` handle: live sessions stream + accept input exactly
    like a fresh spawn (history replayed first); previous-run sessions are
    read-only replays.
  - The Code terminal panel's **History** view (`src/code/TerminalHistory.tsx`)
    lists past sessions and renders their output in a read-only xterm.
- Bridged to `window.chatoss.terminal` — the app-facing names are
  `terminal.listSessions()`, `terminal.attachSession(id)` (metadata + `output`
  base64 history), `terminal.reattachSession(id)` (live handle, same shape as
  `spawn()`), and `terminal.killSession(id)` (kill + delete the record).

**Terminal = full machine access.** The approval prompt must say so plainly.
The companion File API covers structured file read/write/save; terminal stays
focused on **running things**.

The persistent-PTY surface (`spawn`/`write`/`resize`/`kill`/`onData`/`onExit`/
`getOutput`/`mount`) is for long-running interactive CLIs. A handle object can't survive the
postMessage boundary (its methods are stripped), so `spawn` returns only the
session **id**; the proxy owns the id and re-dispatches each method by it.
`mount(element, id)` renders a real xterm.js terminal — the OS bundles xterm.js
(`src/lib/terminalAssets.ts`, injected as `window.__chatossXtermAssets`) so the
app needs no vendored library. `getOutput(id)` returns the accumulated output
(up to ~64KB) so an AI agent can read the current terminal state at any time,
not just via streaming `onData` from the first chunk.

### 2.5 Global File API (`lib/fileApi.ts`)

Structured file access via native OS dialogs, complementing the Terminal API.

- `fileApi.openDialog({ appId, justification, filters })` → approval prompt
  (capability `fileAccess`); on approval returns selected file handles.
- `fileApi.saveDialog({ appId, justification, filters })` → native save dialog.
- `fileApi.readFile(path)` → text or arrayBuffer.
- `fileApi.writeFile(path, contents)` → write to disk.
- `fileApi.pickFolder({ appId, justification })` → folder selection.
- Built-ins pre-approved; external apps prompted citing manifest capability
  `fileAccess` (distinct from `fileDrop`).
- Bridged to `window.chatoss.files` (alongside the drag-drop `onDrop` handler).

## 3. App-scoped state & tools (NOT shared)

### 3.1 App-scoped data (`lib/scopedDataStore.ts`)

Private state per app that does **not** enter the Global Data Store. An app's
manifest declares `scopedDataKeys`. The runtime gives it a private sandboxed
store backed by SQLite with per-app-id namespacing (domain `scoped_data`, key
prefix `appId::key`). APIs: `scopedGet`/`scopedSet`/`scopedDelete`, scoped to
the calling app. **Scoped data is never readable by other apps and never
advertised globally.** A value over ~256KB is offloaded to `blobs/<sha256>`
(a `__chatoss_blob` pointer sits in the row); reads resolve it transparently,
and a one-time boot migration offloads existing oversized values — the value is
preserved byte-identically.

### 3.2 App-scoped tools

Apps can register tools that only **their** chat calls see, without polluting
the Global Tools Store. Implemented via `chatApi.runTurn` — an app passes its
own tool definitions, merged with (but kept distinct from) the global tools for
that call only. Persisted per app (domain `scoped_tools`). Scoped tools are
namespaced `appId__toolName` and never enter `getGlobalTools()`.

## 4. The approval model

**`lib/approvals.ts` + UI** — the shared machinery behind every capability
request.

```
requestApproval({ appId, appName, capability, what, why, actions })
  → Promise<grant decision>
```

- Persists grants to SQLite (domain `app_grants`:
  `appId × capability × scope → 'always' | 'session' | 'denied'` + timestamp).
  **Scopes narrow a grant**: a data-store key, a tool name, a terminal command
  prefix (the first word — "Allow always" for `git` never covers `rm`), or an
  app-update's target version.
- Renders a modal (reuses the `ConfirmDialog` pattern) showing the app name,
  the capability (+ scope), the `what`/`why` from the manifest, and
  **Allow once / Allow always / Deny** (`app-update` prompts offer only
  Update-anyway / Keep-current — "always" must never pre-approve future
  permission escalations).
- **Built-in apps short-circuit to `'always'` without a prompt.**
- External apps always prompt unless a prior `'always'` grant exists.
- **Inspection/revocation** — `listGrants(appId)` + `revokeAllGrants(appId)`
  back the Apps manager's per-app **Permissions panel** (grant rows + "Reset
  permissions").

This is what enforces *"requires approval from the user with a description of
what and why written into the metadata of the app"* for every non-built-in
capability.

## 5. The `.aip` format — real apps

A `.aip` **is a zip archive** of an app folder (the way `.ipa`/`.apk` are zips
with a custom extension). `lib/aip.ts` owns the format (parse/build/validate);
`lib/externalApps.ts` owns the installed-app store.

```
my-app.aip             (a zip; .zip extension also accepted at install)
├── app.json           ← manifest (required, at the root)
├── index.html         ← entry point (required; "entry" defaults to it)
├── main.js            ← vanilla JS/CSS/assets, any names, any folders
├── style.css
├── icon.png           ← the app icon (named by "icon" in the manifest)
└── libs/              ← vendored library files (optional)
    └── jspdf.umd.js
```

Parse rules (`parseAipBytes`): junk stripped (`__MACOSX/`, `.DS_Store`); a
single shared root directory is stripped (zipping the folder itself works);
`app.json` must validate; the entry file must exist; unpacked size ≤ 20 MB;
`builtIn` is **forced false** (a file can't claim pre-trust); ids may not use
the reserved `com.chatoss.*` prefix or collide with built-in section ids.

### 5.1 The manifest (`app.json`)

```json
{
  "id": "com.example.myapp",
  "name": "My App",
  "version": "1.0.0",
  "description": "What this app does.",
  "icon": "icon.png",
  "entry": "index.html",
  "capabilities": ["terminal", "chatApi", "fileDrop", "fileAccess"],
  "dataStoreRequests": [
    { "key": "myapp.notes", "what": "Shared notes list", "why": "So other apps can read your notes." }
  ],
  "toolsStoreRequests": [
    { "toolName": "create_note", "description": "Create a note", "why": "Lets the AI create notes in this app." }
  ],
  "scopedDataKeys": ["myapp.notes.local"],
  "scopedTools": []
}
```

- Only `id`, `name`, `version`, `description` are required. `entry` defaults to
  `index.html`; array fields default to empty (`normalizeManifest`).
- **`icon`** — an image file in the archive (PNG/JPEG/WebP/GIF/SVG). Extracted
  to a data URL at install; shown in the dock pill, the Apps manager, and the
  running app's titlebar. No icon → first-letter fallback.
- **`builtIn: true`** → auto-approved, no prompts. Only the built-in apps set
  this, and only in code — it is ignored/forced false for installed files.
- **`capabilities`** — `terminal` (run commands), `chatApi` (use the chat engine),
  `fileDrop` (drag-and-drop file import), `fileAccess` (native-dialog file
  read/write/save), `webSearch` (web search/fetch), `webview` (real web windows,
  allowlist-enforced), `notifications`, `clipboardRead`/`clipboardWrite`,
  `hostHttp` (network, allowlist + SSRF guard), `globalShortcut`, `openExternal`
  (browser/mailto, allowlist-enforced), `background` (scheduled tasks), `documents`
  (generate PDF/DOCX/XLSX/PPTX/JPG/PNG via the OS), `boards` (read/move/update
  Kanban cards), `sqlite` (the app's own private SQLite databases — see §10).
  `fileDrop` and `fileAccess` are distinct.

### 5.2 Install lifecycle (`lib/externalApps.ts`)

- **Install** — the Apps app accepts a dropped/picked `.aip`; bytes →
  `parseAipBytes` → `installExternalApp`: the record (manifest + files as
  base64 + icon data URL) persists in SQLite domain `external_apps`
  (localStorage in the browser preview), and a light entry (id, name, icon,
  dockVisible) registers in the app registry so the dock renders a pill.
  Installing the **same id again updates the app in place** — and if the
  update requests permissions the installed version doesn't have (new
  capability / data key / global tool), `manifestAdditions` diffs them and an
  **approval prompt lists the exact additions** (capability `app-update`,
  scoped to the incoming version so a denial doesn't block future versions;
  the modal offers only Update-anyway/Keep — never "always"). Deny keeps the
  installed version byte-for-byte.
- **Run** — App.tsx keeps `externalAppId` state; the dock pill (or Apps/Docs
  buttons) sets it and `AppRuntimeView` mounts the app OVER the section
  content (sections stay mounted; modal overlays render above the app —
  z-index contract: sections < app overlay (100) < modals (200)).
- **Remove** — Apps-manager Remove (confirm) → record + registry entry
  deleted. Scoped data and grants are keyed by app id and survive, so
  reinstalling restores them. Built-ins are permanent (never removable).
- **Export** — rebuilds the original zip from the stored files.
- The Docs app's example (`src/docs/exampleApp.ts`) installs through this same
  pipeline — the docs and the artifact share one source and cannot drift.

### 5.3 The sandbox boundary + the aip:// protocol

The app's entry HTML runs in a **sandboxed iframe** (`sandbox="allow-scripts"`,
no `allow-same-origin`) isolated from ChatOSS's React tree.

**How the app's files load — two paths, one proxy script
(`lib/appBridgeProxy.js`, shared verbatim):**

- **Desktop (the real app):** the iframe loads
  `aip://<app-id>/<entry>` and a custom Tauri URI-scheme handler
  (`src-tauri/src/aip.rs`) serves every file straight from the SQLite record —
  correct MIME by extension, `Access-Control-Allow-Origin: *` (the sandboxed
  frame is an opaque origin), `Cache-Control: no-store` (records change on
  update). Relative references (`<script src>`, `<img>`, CSS `url()`,
  `fetch('data.json')`) resolve naturally — no inlining, no rewriting. The
  handler injects the bridge proxy as the first head script of every
  `text/html` response. App ids are enforced lowercase at install because
  they become URL hosts.
- **Browser preview (no Tauri):** srcdoc fallback — the runtime inlines the
  app's own `<script src>` / stylesheet `<link>` tags in place (preserving
  attribute order and `type="module"`), rewrites binary asset references to
  data URLs, and injects the same proxy source inline.

The postMessage protocol is **sessionless**: the parent routes by
`event.source` and messages carry `__chatoss: 'v1'`. The app has **no direct
DOM access** to ChatOSS; its only interface is the bridge — and
**function-valued options cross the boundary too**: callbacks (`onToken`,
`onToolCall`, `data.onChanged` handlers, global-tool handlers) become markers
the parent hydrates into invoke-back functions with awaited return values,
and `AbortSignal`s are bridged as abort messages.

## 6. The capability bridge (`window.chatoss.*`)

The single injected object every `.aip` app's sandbox can call:

```js
window.chatoss = {
  v1: 'chatoss.v1',              // version tag
  data: {                        // Global Data Store
    get(key),
    set(key, value),             // built-in: direct; external: declared key + prompt
    requestSet(key, value),      // external: always prompts
    onChanged(key, callback),    // fires until the app closes (incl. other apps' writes)
  },
  scopedData: {                  // app-scoped (never shared, never prompts)
    get(key), set(key, value), delete(key),
  },
  tools: {                       // Global Tools Store
    register(def, handler?),     // built-in: direct; external: prompts. handler
                                 // answers other agents' calls while the app is open
    requestRegister(def, handler?),
    list(),
  },
  scopedTools: {                 // app-scoped (never shared); names kept verbatim
    register(def), list(),
  },
  chat: {                        // Global AI Chat API (capability: chatApi)
    listModels(),                // → [{ id, name, source, capabilities,
                                 //      contextLength, available, unavailableReason?,
                                 //      effort? }]   // reasoning support per model
                                 //      (false/absent = no effort control;
                                 //       true = supported; or the level list)
    getDefaultModel(),           // → opaque model id used when runTurn omits model
    runTurn({ messages, model?, tools?, onToken?, onThinking?, onToolCall?,
              onToolProgress?, think?, effort?, signal? }),
    // → { content, thinking, toolCalls, usage?, aborted }
    //   effort: 'low'|'medium'|'high'|'max' — reasoning budget (same knob the
    //           Code app's effort selector uses); overrides `think` when given.
    //   onToolProgress({ toolName, status, message? }) — fires at tool start +
    //           finish (status: 'start'|'progress'|'done'|'error') so an app
    //           chat can show live tool-execution status.
  },
  web: {                         // Global Web API (capability: webSearch)
    search(query, maxResults?),  // → [{ title, url, content }]
    fetch(url),                  // → { title, content, links }
  },
  terminal: {                    // Global Terminal API
    requestSession({ justification }),  // built-in engines only (handles don't cross postMessage)
    exec(command, opts?),        // → { output, exitCode, timedOut, cancelled } | null when denied.
                                 // Approval is per command-PREFIX (first word)
    spawn(cmd, { args?, cwd?, cols?, rows? }),  // → session id | null (persistent interactive PTY).
                                 // Approval is per command-PREFIX, like exec. The id is all that
                                 // crosses the bridge — a handle object can't survive postMessage
                                 // (its methods are stripped), so the proxy owns the id and you call
                                 // write/resize/kill/onData/onExit BY id. Use it for long-running
                                 // interactive CLIs (codex, claude, npm run dev, …) that stream live.
    write(id, data),              // feed stdin to a spawn() session
    resize(id, cols, rows),       // resize a session's PTY
    kill(id),                     // kill a session + clean up
    onData(id, cb),               // cb(chunk:string) fires per output chunk (base64-decoded)
    onExit(id, cb),               // cb(code:number|null) fires once when the child exits
    mount(element, id, opts?),   // render a REAL xterm.js terminal bound to a spawn() session into
                                 // a DOM element. The OS bundles xterm.js (injected as
                                 // window.__chatossXtermAssets), so the app needs no vendored lib.
                                 // Returns { dispose() }. Wires session output → terminal and
                                 // terminal input → session stdin automatically.
  },
  files: {                       // Global File API + drag-drop
    onDrop(callback),            // fileDrop capability; files carry text()/arrayBuffer()
    openDialog({ filters }),     // fileAccess capability
    saveDialog({ filters }),
    readFile(path),              // text
    writeFile(path, contents),   // string OR binary (ArrayBuffer/TypedArray/Blob → base64'd to Rust)
    pickFolder(),
  },
  documents: {                  // Document generation (capability "documents", declare-only)
    generate({ type, content }),// → { bytesB64, ext, mimeType }; OS bundles the generators
    save({ type, content, defaultPath? }), // generate + save dialog + write → path | null
    base64ToBytes(b64),         // decode generate()'s bytesB64 → Uint8Array for writeFile
  },
  db: {                          // Private SQLite databases (capability "sqlite", declare-only)
    open(name),                  // → { exec(sql) → affected rows, query(sql, params?) → rows,
                                 //     close() } | null. Files: <app-data-dir>/app-dbs/<app-id>/<name>.db
  },
  boards: {                      // Kanban boards (capability "boards", declare-only)
    list(),                      // → [{ id, name }]
    get(id),                     // → { id, name, columns: [{ id, name }], cards: [{ id, title, description?, columnId, done? }] }
    moveCard(boardId, cardId, toColumnId),  // append the card to the end of the target column
    updateCard(boardId, cardId, { title?, description?, done? }),  // done also completes + moves to Done
    createCard(boardId, { title, description?, columnId }),        // → new card id (appended to columnId)
    createColumn(boardId, { name }),                               // → new column id (appended to the end)
  },
  manifest: {                    // read-only self
    get(),
  },
}
```

Each method routes to the corresponding `lib/*` module and enforces the
approval rule: built-in pass-through, external → prompt using the app's manifest
justifications. The surface is small, versioned (`chatoss.v1`), and documented
here — and user-facing in the Docs app's API reference (which must be kept in
sync with `lib/appBridge.ts`).

**Model choice:** an app with `chatApi` may call `chat.listModels()` to build its
own picker, persist an opaque model `id` per project/workspace, and pass that id
to `runTurn({ model })`. The shell publishes the same installed-local +
saved-cloud + user-configured model choices used by its picker, with display
metadata and an `available` flag. Credentials, tokens, account identity, provider
configuration, and unsaved cloud-catalog entries never cross the bridge.
`chat.getDefaultModel()` returns the current app-wide default for seeding a new
workspace; omitting `model` retains the same default behavior.

**Chat isolation:** an external app's `runTurn` advertises ONLY the tools the
app passes (+ its scoped tools) — `advertiseGlobalTools: false`. External apps
cannot silently invoke the user's MCP tools or the built-in apps' tools; the
Global Tools Store flows into built-in engines only. The one deliberate
exception: an app that declares the **`webSearch`** capability also gets the
OS's `web_search`/`web_fetch` tools (answered by ChatOSS, not the app's
`onToolCall`) and the matching `window.chatoss.web.search`/`fetch` API. Both
ride the user's web backend (a signed-in Ollama account, or a paid ChatOSS
plan) and are refused with a clear error when none is available.

## 7. Document generation (PDF/DOCX/XLSX/PPTX/JPG/PNG)

Apps create office/image documents TWO ways:

### Tier 0 — the OS documents API (capability `documents`; no prompt)

The OS bundles the browser-pure generators (`jspdf`, `xlsx`/SheetJS, `docx`,
`pptxgenjs`) and builds real file bytes in the host context — so an app exports
a PDF/Word/Excel/PowerPoint/image with **no vendored library, no build step,
and no `window.print()`** (which is blocked in the sandboxed iframe — the
sandbox grants no `allow-modals`). Declare `"documents"` and call
`window.chatoss.documents.generate({ type, content })`; you get back the file
bytes as base64, which you write to disk via the File API — or use the
one-call `documents.save()` helper that runs the save dialog for you:

```js
// app.json: "capabilities": ["documents", "fileAccess"]
// The simplest PDF — give it text, get back bytes, save them:
const { bytesB64 } = await window.chatoss.documents.generate({
  type: 'pdf',
  content: { title: 'Report', paragraphs: ['First paragraph.', 'Second paragraph.'] }
});
const path = await window.chatoss.files.saveDialog({
  defaultPath: 'report.pdf',
  filters: [{ name: 'PDF', extensions: ['pdf'] }]
});
if (path) await window.chatoss.files.writeFile(path, window.chatoss.documents.base64ToBytes(bytesB64));

// Or the one-call helper (generate + save dialog + write):
const saved = await window.chatoss.documents.save({
  type: 'xlsx',
  content: { sheets: [{ name: 'Q1', rows: [['Item', 'Qty'], ['Widget', 42]] }] },
  defaultPath: 'q1.xlsx'
});
// saved = the chosen path, or null if cancelled/denied
```

Supported types and their `content` shapes:

| type | content | notes |
|------|---------|-------|
| `pdf` / `docx` | `{ title?, blocks?, paragraphs?, text? }` | `blocks` keeps formatting (see below); `paragraphs`/`text` are plain text only |
| `xlsx` | `{ sheets?: { name?, rows: (string\|number\|boolean\|null)[][] }[] }` | one+ worksheets of rows |
| `pptx` | `{ title?, slides?: { title?, bullets?: string[] }[] }` | one slide per entry |
| `jpg` / `png` | `{ image: string }` | `image` = a data URL or http(s) URL, re-encoded |

**PDF/DOCX formatting — two content shapes.** The generators accept both; use
the one that matches your content or the export's formatting won't match what
the app's editor/preview shows:

- **Plain text** — `{ paragraphs?: string[], text?: string }`. Every paragraph
  becomes one unstyled line. No bold/italic/headings/lists. Markdown or HTML
  passed here renders as literal text (it is NOT parsed), so formatting is
  lost — do not pass rich content through this shape. `paragraphs` is one
  entry per paragraph; `text` is split into paragraphs on line breaks (a
  single `\n` or a blank-line run each end a paragraph), so a creator's
  newline-separated lines stay separate in the export.
- **Structured blocks** — `{ blocks: DocumentBlock[] }`. Carries headings,
  inline bold/italic/underline runs, and bullet/numbered lists into the file,
  so what the app renders is what exports. Takes precedence over
  `paragraphs`/`text`. **For any formatted content, use `blocks`** — the
  export only matches the app's HTML/CSS preview when you convert the
  editor's content to `blocks`/runs before calling `generate()`.

```js
content: {
  title: 'Project Brief',
  blocks: [
    { type: 'heading', level: 1, text: 'Overview' },
    { type: 'paragraph', runs: [
        { text: 'This is ' }, { text: 'bold', bold: true },
        { text: ' and ' }, { text: 'italic', italic: true }, { text: ' text.' }
    ]},
    { type: 'list', list: { type: 'bullet', items: ['Design', 'Build', 'Ship'] } },
    { type: 'list', list: { type: 'number', items: ['Step one', 'Step two'] } }
  ]
}
```

A `DocumentBlock` is one of `{ type:'heading', level:1|2|3, text }` |
`{ type:'paragraph', runs: TextRun[] }` |
`{ type:'list', list: { type:'bullet'|'number', items: (string|TextRun[])[] } }`.
A `TextRun` is a plain `string` (unstyled) or
`{ text, bold?, italic?, underline? }`. The API does NOT parse markdown or
HTML — convert rich content to blocks/runs yourself before calling
`generate()`. Put spaces INSIDE runs (the API does not insert a space between
adjacent runs). Supported inline styles are bold, italic, underline only (no
colors/fonts/sizes beyond the built-in heading/title sizes); for pixel-perfect
layout, vendor your own library (Tier 1 below).

`documents` is a **declare-only** capability: it touches no machine resources
and no network — the bytes stay in the app's sandbox until the app itself
writes them via the (separately-gated) File API — so it never prompts.

### Tier 1 — vendor your own library (no capability beyond `fileAccess`)

For full layout control, vendor a browser-pure JS library into the app folder
and generate bytes in the iframe yourself:

1. **Vendor a browser-pure JS library** into the app folder
   (`jspdf`, `pdf-lib`, `SheetJS/xlsx`, `exceljs`, `docx`, `pptxgenjs`).
2. `<script src="libs/jspdf.umd.js">` it from `index.html`.
3. The library generates the document bytes (a `Blob`/`ArrayBuffer`) inside the
   sandboxed iframe — pure JS, no Node, no native binaries.
4. `window.chatoss.files.saveDialog()` asks the user where to save.
5. `window.chatoss.files.writeFile(path, bytes)` writes it to disk.

**No npm, no build step.** Every `.aip` is a self-contained, portable folder.

The three tiers of app capability:

| Tier | How | When |
|------|-----|------|
| **OS documents API** | `window.chatoss.documents.generate()` (OS bundles the libs) | The common case — quick PDF/Word/Excel/PPT/image export, no vendoring |
| Vendor a browser library | Drop `.js` in folder, generate in-iframe, save via File API | Full layout control over PDF/DOCX/XLSX/PPTX |
| Terminal + Node/Python script | `window.chatoss.terminal.exec()` runs a host script | Needs real `npm install` / native modules |
| AI-generated content | `window.chatoss.chat.runTurn()` produces text, a lib/API formats it | AI writes the document |

## 8. Built-in app contributions

Each built-in app ships a manifest declaring what it contributes to the global
stores (pre-approved, no prompts):

| App | Data Store keys | Tools Store contributions |
|-----|----------------|--------------------------|
| Connect | — | MCP tools (generalizes the current `mcpRuntime` append) |
| Kanban | `kanban.boards`, `kanban.folders` | kanban tools |
| Code | — | code tools |
| Auto | `auto.automations` | automation tools |
| Chat | — | — |
| Models | — | — |
| Apps | — | — |
| Docs | — | — |

MCP tools flow **through** the Global Tools Store as Connect's contributions;
the engines read from `getGlobalTools()` instead of appending MCP tools ad-hoc.

## 9. Sandbox security summary

- App code runs in an isolated iframe/webview — no direct DOM access to ChatOSS.
- The only OS interface is `window.chatoss.*`, injected per-app with that app's
  manifest + grants.
- Every non-built-in capability requires user approval, citing manifest metadata.
- Terminal = full machine access (prompt says so).
- File API = user-chosen paths only (open/save/pick dialogs).
- Scoped data/tools are namespaced and never leak across apps or into global.
- Built-in apps are pre-trusted and never prompt.

## 10. Private SQLite databases (capability `sqlite`)

An app that declares `"sqlite"` in its manifest gets its own **private,
persistent SQLite database files** — real `.db` files on disk, not a sandbox
shim. It's the app's own storage (like `scopedData`, but relational and
queryable), so the capability is **declare-only: no approval prompt** — the
manifest declaration shown on the install screen IS the consent, and the user
can switch it off any time in the app's Permissions modal.

### 10.1 The API surface (`window.chatoss.db`)

```js
// app.json: "capabilities": ["sqlite"]

const db = await window.chatoss.db.open('notes');   // → handle | null
if (!db) return;                                    // null = capability off/denied

await db.exec(`CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT
)`);

const inserted = await db.exec("INSERT INTO notes (title, body) VALUES ('hi', 'there')");
// inserted = 1 (affected row count)

const rows = await db.query('SELECT id, title FROM notes WHERE title = ?', ['hi']);
// rows = [{ id: 1, title: 'hi' }]  — array of objects keyed by column name

await db.close();  // drops the cached connection; the FILE persists
```

- **`db.open(name)`** → a handle `{ exec, query, close }`, or `null` when the
  capability is off. `name` is sanitized by the OS (`[a-zA-Z0-9_-]` only, ≤64
  chars — path separators and `..` are rejected), so an app can never reach
  outside its own directory. A handle object can't cross the postMessage
  boundary, so the proxy owns the name and re-dispatches each method (the same
  shape as `terminal.spawn`'s session id).
- **`handle.exec(sql)`** → runs DDL/DML (`CREATE TABLE`, `INSERT`, `UPDATE`,
  `DELETE`, …) and returns the **affected row count**. No parameters.
- **`handle.query(sql, params?)`** → runs a parameterized statement and returns
  **rows as an array of objects** keyed by column name. `params` is a JSON
  array bound positionally to `?` placeholders (never string-interpolated —
  SQL injection is impossible). Values come back as string/number/boolean/null;
  blobs arrive as base64 strings.
- **`handle.close()`** → drops the cached connection (idempotent). The database
  file persists — that's the point.

### 10.2 Where the files live

Each app's databases live under the same Application Support base the content
store uses:

```
<app-data-dir>/app-dbs/<app-id>/<name>.db
```

The app id is part of the path, so databases are **strictly per-app and
private** — no app can open another app's files, and uninstalling an app leaves
its databases behind (like scoped data, they survive for a reinstall).

### 10.3 Enforcement (OS-level, not just the bridge)

- The bridge (`lib/appBridge.ts`) refuses `db.*` for apps that didn't declare
  `sqlite` (the same `capOff` gate as every other capability).
- **Every Rust command re-verifies the app's INSTALLED manifest** — the
  `external_apps` content-store record, the same one the aip:// protocol reads —
  and rejects calls from apps that don't declare `sqlite`
  (`src-tauri/src/app_db.rs`). A forged `invoke()` from the sandboxed frame is
  refused here even if it bypasses the bridge.
- The app id is filled in by the host from the manifest, never from app args,
  and database names are sanitized in Rust — app JS cannot widen either.