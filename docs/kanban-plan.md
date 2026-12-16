# Kanban section — build plan

This document is the shared spec for adding a **Kanban** section to chat-oss. The
foundation (section switcher + three-pane Kanban shell + data model + store) is
already merged. The remaining work is split into independent tasks that can run
**in parallel in separate worktrees** without colliding, because each task owns a
distinct set of files and they all build on one stable store contract.

Read this whole file before starting your task.

---

## What we're building

- A top-of-sidebar segmented control (**Chat | Kanban**) — _done in the foundation._
- A **Kanban section** where users manage Kanban **projects** (boards). Each board
  has any number of named **columns**, each holding any number of **cards**.
- In Kanban mode the layout is three panes:
  `[ chat rail ] [ collapsible projects rail ] [ board ]`
- The **chat lives in the left rail** (not bottom-right like the Chat section). It
  is a full chat with its own conversation list + folders, model picker,
  fast/thinking toggle, and context-window/token accounting — full parity with the
  main composer.
- The Kanban chat can **run tool calls** to create/edit/delete columns and cards,
  and the **current board is auto-attached** to its context. Users can also edit
  the board by hand.
- In the **Chat section**, users can type `@project-name` to attach one or more
  boards' data to the chat's context.

### Product decisions already made

- **Separate Kanban chats** (their own conversation list + folders), not shared
  with the Chat section.
- **Auto-attach the current board** to the Kanban chat's context.
- **Project management UX:** a collapsible projects rail to the right of the chat
  rail (already laid out by the foundation). The board area shows a "No project
  open" empty state until a project is selected. (This was chosen over an
  Asana-style landing page so you can switch projects without leaving the board,
  and over cramming projects into the chat rail.)

### Conventions (follow these)

- **Hand-roll drag-and-drop** to match the existing chat→folder DnD in `App.tsx`
  (`dataTransfer.setData('text/...')`, `onDragStart/Over/Drop`). **Do not add npm
  dependencies.**
- Persist via `localStorage` (the foundation's `storage.ts` already does this for
  boards; chat storage keys are reserved there too).
- Style with the existing CSS variables (`var(--text)`, `var(--surface-2)`, …) so
  light/dark both work. The app defaults to **light**.
- TypeScript is strict with `noUnusedLocals`/`noUnusedParameters` — keep it clean.
- Match the surrounding code's style and comment density (explain _why_, not what).
- Verify your work in the browser preview (`.claude/launch.json` → `chat-oss`):
  switch to Kanban mode and exercise your feature.

---

## Architecture & file map

```
src/
  App.tsx                       FOUNDATION — section state + wiring. Task 5 only.
  components/
    SectionSwitcher.tsx(.css)   FOUNDATION — Chat|Kanban toggle. Don't edit.
    ChatPanel.tsx               Task 5 (mentions) only.
    Composer / ModelSelector    Reusable; import read-only if useful.
  lib/
    ollama.ts                   Task 4 (tools) only.
    context.ts                  Task 5 (mentions) only — additive helpers.
    mentions.ts                 Task 5 — NEW.
    kanbanTools.ts              Task 4 — NEW.
  kanban/
    types.ts                    FOUNDATION — data model. Don't edit.
    storage.ts                  FOUNDATION — localStorage. Don't edit.
    useKanbanStore.ts           FOUNDATION — the store contract. Don't edit.
    KanbanSection.tsx           FOUNDATION — three-pane host. Don't edit.
    kanban.css                  FOUNDATION — base layout. Don't edit (add your own).
    KanbanProjectsRail.tsx      Task 1 — replace the stub. (+ your own .css)
    KanbanBoard.tsx             Task 2 — replace the stub. (+ your own .css)
    KanbanChatSidebar.tsx       Task 3 — replace the stub. (+ your own .css)
    useKanbanChat.ts            Task 3 — NEW; Task 4 extends it.
```

**Golden rule for conflict-free parallel work:** only edit the files your task
owns. Everything in the Kanban domain talks to the store via `useKanbanStore`'s
return value (passed to each pane as the `kanban` prop) — consume it, don't change
it. If you genuinely need a new store method, add it; never change an existing
signature.

### The store contract (`KanbanStore` in `useKanbanStore.ts`)

Each pane already receives `kanban: KanbanStore`. Available methods:

```
boards, folders, activeBoardId, activeBoard, setActiveBoardId
createBoard(name?, folderId?) → id      renameBoard(id, name)   deleteBoard(id)
moveBoardToFolder(id, folderId|null)     toggleBoardPinned(id)
createFolder(name?) → id                 renameFolder(id, name)  deleteFolder(id)
addColumn(boardId, name) → id            renameColumn(boardId, colId, name)
deleteColumn(boardId, colId)             reorderColumns(boardId, orderedColIds[])
addCard(boardId, colId, {title, description?}) → id
updateCard(boardId, colId, cardId, {title?, description?})
deleteCard(boardId, colId, cardId)
moveCard(boardId, fromColId, toColId, cardId, toIndex)
getBoard(id)                             serializeBoardForContext(id) → markdown
```

`serializeBoard(board)` and `loadBoards()` are also exported (pure helpers) for
the mentions task, which needs to read boards from outside the Kanban section.

---

## Tasks

> Dependencies: **Tasks 1, 2, 3, and 5 run fully in parallel.** **Task 4 depends on
> Task 3** (it extends `useKanbanChat.ts`) — start it after Task 3 lands.

### Task 1 — Projects rail (CRUD + folders)

**Owns:** `src/kanban/KanbanProjectsRail.tsx` (replace stub) + a new co-located
`KanbanProjectsRail.css`; optionally a `KanbanProjectMenu.tsx` popover.

Turn the stub into the project browser. The rail already receives
`{ kanban, collapsed, onToggleCollapse }` and its collapse/reopen is handled by the
foundation — focus on the contents:

- A "New project" action → `kanban.createBoard()` then start inline-rename.
- List projects; clicking one calls `kanban.setActiveBoardId(id)`; highlight the
  active one. Show pinned at top, then folders, then ungrouped — mirror the Chat
  section's sidebar sections in `App.tsx`.
- Per-project context menu (reuse the `ConversationMenu` pattern / portal):
  rename, pin/unpin, move to folder, new folder, delete (with `ConfirmDialog` for
  delete).
- Folders: create/rename/delete, collapse/expand, and **drag a project into a
  folder** (hand-rolled DnD like chat→folder). Deleting a folder keeps its
  projects (the store already does this).
- Inline rename via double-click and via the menu.

**Acceptance:** create several projects and folders, rename/delete/pin/move them,
drag between folders, select one to open its board. State persists across reload.

### Task 2 — Board UI (columns + cards)

**Owns:** `src/kanban/KanbanBoard.tsx` (replace stub) + new `KanbanColumn.tsx`,
`KanbanCard.tsx`, `CardEditor.tsx` (names flexible) + a co-located CSS file.

Render `kanban.activeBoard` as a horizontal row of columns; keep the existing "No
project open" empty state for when there's no active board.

- Columns: "Add column" → `kanban.addColumn`; rename inline (`renameColumn`);
  delete (`deleteColumn`, confirm if it has cards); **reorder columns by drag**
  (`reorderColumns`).
- Cards: "Add card" in a column → `kanban.addCard`; click a card to open a detail
  editor (title + multiline description) → `kanban.updateCard`; delete
  (`deleteCard`); **drag cards within and across columns** (`moveCard` with target
  index). Hand-roll DnD.
- Show card counts per column. Horizontal scroll when columns overflow.

**Acceptance:** add/rename/delete/reorder columns; add/edit/delete cards; drag
cards within and across columns and reorder columns; everything persists.

### Task 3 — Kanban chat sidebar

**Owns:** `src/kanban/KanbanChatSidebar.tsx` (replace stub) + new
`src/kanban/useKanbanChat.ts` (the chat engine) + a co-located CSS file.

Build a full chat in the left rail, with its **own** conversations + folders
(separate from the Chat section). Storage keys are reserved:
`CHAT_CONVERSATIONS_KEY` / `CHAT_FOLDERS_KEY` in `storage.ts`; the
`KanbanConversation` type is in `types.ts`.

- `useKanbanChat.ts`: conversation CRUD + folders + streaming, modeled on
  `App.tsx`'s `runTurn`/`streamChat` flow. Reuse `lib/ollama.ts` (`streamChat`,
  `getModelContextLength`) and `lib/context.ts` (`fitToContext`,
  `estimateConversationTokens`, `contextWindow`) — **import read-only, don't edit
  them.**
- Composer parity: reuse the existing `Composer`/`ModelSelector` if practical, or
  mirror them. Must include the **model picker**, **Fast/Thinking** toggle (seed
  from `chat.defaultReasoning`), and the **context-window/token gauge** with the
  same trimming behavior as the main chat.
- **Auto-attach the active board:** prepend `kanban.serializeBoardForContext(
  kanban.activeBoardId)` to the system context each turn so the model always sees
  the current board. Bind new conversations to `activeBoardId` (`boardId` field).
- The rail already mounts the `SectionSwitcher` at the top and a footer; keep a
  back-to-Chat path working.
- Leave a clean seam for Task 4: a single place that builds the request and
  handles the stream, so tool support can be added without restructuring.

**Acceptance:** start/rename/delete/folder Kanban chats; pick a model; toggle
Fast/Thinking; stream a reply; the token gauge tracks usage and trims to the
model's window; asking "what's on my board?" works because the board is in
context.

### Task 4 — Kanban chat tool-calling (depends on Task 3)

**Owns:** new `src/lib/kanbanTools.ts`; edits to `src/kanban/useKanbanChat.ts`
(Task 3's file — that's why this is sequenced after Task 3) and `src/lib/ollama.ts`.

Let the model edit the board by talking to it.

- Extend `ollama.ts`: add optional `tools` to `streamChat`, parse `tool_calls`
  from the streamed `message`, and extend `ChatTurn` to allow `role: 'tool'` +
  `tool_calls`/`tool_name` fields per Ollama's `/api/chat` tool schema. Gate on the
  model's `tools` capability; degrade gracefully when unsupported.
- `kanbanTools.ts`: define tool schemas for `add_column`, `rename_column`,
  `delete_column`, `add_card`, `update_card`, `delete_card`, `move_card` (operate
  on the active board), plus an executor that maps a tool call to the matching
  `kanban` store method and returns a result string.
- In `useKanbanChat.ts`: run the tool-call loop — stream, if the model emits tool
  calls execute them against the store, append tool results, and continue until
  the model produces a final answer. Surface tool actions in the transcript.

**Acceptance:** "add a Done column", "move the login card to In Progress",
"delete the empty column" all mutate the board live and the UI updates. Models
without tool support still chat normally.

### Task 5 — `@project` mentions in the Chat section

**Owns:** new `src/lib/mentions.ts` + a new `mentions.css`; edits to
`src/components/ChatPanel.tsx`, `src/App.tsx`, and `src/lib/context.ts`.

In the **main** Chat composer, typing `@` offers an autocomplete of board names;
selecting one attaches that board to the chat's context. Multiple boards can be
attached.

- Read boards from outside the Kanban store via `loadBoards()` (from
  `kanban/storage.ts`) and serialize with `serializeBoard()` (from
  `kanban/useKanbanStore.ts`) — both are exported. Do **not** lift the Kanban store
  into `App.tsx`.
- Autocomplete popover in the composer (match `@name`, fuzzy ok); inserting a
  mention adds a removable **chip** above the input listing attached boards.
- On send, inject the serialized boards into the context (a system preamble in
  `runTurn`) and account for their tokens in the existing gauge via
  `lib/context.ts`. Respect the trimming in `fitToContext`.
- Handle names with spaces sensibly (e.g. match on click rather than requiring an
  exact token).

**Acceptance:** type `@`, pick two different boards, see two chips, send, and the
model can answer questions about both boards; token count reflects the attached
data; removing a chip drops it from context.

---

## Notes for every task

- The foundation persists the active section and board; don't fight it.
- Don't edit `KanbanSection.tsx` — every pane already gets what it needs via props.
- If you spot a missing store method, add it to `useKanbanStore.ts` (additive
  only) and note it in your PR so other tasks can pick it up.
- Keep CSS in your own co-located file; leave `kanban.css` to the foundation. The
  `.kanban-placeholder` styles become dead once stubs are replaced — fine to leave.
