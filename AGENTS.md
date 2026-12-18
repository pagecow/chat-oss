# AGENTS.md — working on ChatOSS

Essential knowledge for any AI agent (or human) working in this repo. **Read this before you start.** If you learn something essential that isn't here, **add it** (see "Keep this file current" at the bottom).

---

## What this app is

**ChatOSS** is a local, private desktop chat app for [Ollama](https://ollama.com), with a clean, minimal UI. **Tauri (Rust shell) + React 19 + TypeScript + Vite.** Everything runs on the user's machine against the local Ollama daemon (`http://localhost:11434`) — no accounts, no cloud.

Four sections, switched by the bottom-dock pills (`SectionSwitcher`):
- **Chat** — a normal streaming chat (`src/App.tsx` + `src/components/ChatPanel.tsx`). Tool-capable models get read-only Kanban tools by default (`list_projects`, `get_board`, `open_project`); full board CRUD only when the user @-attaches a board (scoped to that board). See "Hybrid Kanban tool advertising" below.
- **Kanban** — projects/boards the user manages by hand *and* via an in-app **AI agent** that edits the board with tool calls (`src/kanban/`).
- **Code** — an agentic coding GUI over a project folder: a file tree + Monaco editor/diff + a **real interactive terminal**, driven by a coding **AI agent** (read/search/edit/run tools) — see "The Code section" below (`src/code/`).
- **Models** — a browse/discover/curate surface for models: installed local Ollama models (copy the name, pull new ones, uninstall) and the cloud (OpenRouter) catalog. **Save** models into the picker's shortlist; **the picker shows ONLY saved cloud models + installed locals — no hardcoded "preview" catalog.** See "The Models section" below (`src/models/`).
- **Connect** — the MCP app: users wire MCP (Model Context Protocol) servers into ChatOSS — featured one-click connectors (GitHub, Stripe, Vercel, Supabase, Resend, Gmail, Expo) + custom HTTP/stdio servers. **Once connected + enabled, a server's tools are advertised to the AI in EVERY app** via the `lib/mcpRuntime.ts` singleton (names `mcp_<slug>_<tool>`). See "The Connect app + MCP runtime" below (`src/connect/`).
- **Apps** — the OS app manager: install third-party **.aip** apps (a .aip IS a zip of an HTML/CSS/JS folder), manage dock visibility, export/remove installed apps. See "The .aip app architecture" below (`src/apps/`).
- **Docs** — the documentation app (right-dock utility): how ChatOSS works + the full build-an-app developer docs, centered on an interactive example app (`src/docs/`). The API pages document `window.chatoss.*` and MUST stay in sync with `lib/appBridge.ts`.

The runtime is a **WKWebView** (macOS) / WebView2 (Windows) / WebKitGTK (Linux) — **not Chrome**. This matters constantly (see Gotchas).

### 🔴 Terminology: ChatOSS is the "OS," each dock section is an "app"
When the owner says **"app"** they mean one of the views reachable by clicking an option in the bottom dock (`AppDock.tsx` / `SectionSwitcher`) — Chat, Kanban, Code, Models, Connect, Apps. Think of **ChatOSS itself as the OS/shell**, and the dock as its taskbar of installed apps: "the Kanban app," "the Models app," "add a new app called Notes" all refer to a *section*, not the whole desktop application. Keep this framing in mind when the owner references "an app" — they are scoping the request to one section's sidebar/chat-pane/content, not the top-level ChatOSS.app shell. **This is now literal architecture, not just vocabulary** — see "The .aip app architecture" below: apps live in a registry (`lib/appRegistry.ts`), are exportable/importable as `.aip` files (`lib/aip.ts`), and are managed in the Apps app.

### 🔴 Built-in section vs `.aip` app — which one is a new app?

**An app that INSPECTS OR ADMINISTERS THE OS ITSELF is a built-in section. `.aip` is for apps that
do user WORK.**

Built-in: Drive, API Explorer, Apps, Docs, Models, Settings. User work: Code, Create, Kanban,
Connect — those are the `.aip` conversion targets (sibling repo `chat-oss-aip-apps`).

The API Explorer was first built as a `.aip` app, on the appealing logic that a tool showing what
the platform offers should be built on the platform. That was wrong, and the reason is concrete: as
a `.aip` it needed a **wildcard `apiRequests` grant** — the broadest permission in the system —
just to read what other apps export. A system app should not have to ask the sandbox for permission
to describe the sandbox. As a built-in it reads `PLATFORM_API_REGISTRY`, `listAppApis()`,
`getGlobalTools()` and `detectPlatform()` directly. Ported in v1.10.1; see
`src/apiexplorer/apiExplorerIndex.ts`'s header.

### 🔴 Convention for new apps: sidebar + CRUD chat-pane + content, left to right
When asked to add a new app (a new dock section), default to the **three-column layout already used by Kanban and Models** unless told otherwise:
1. **Left: a library/sidebar** of the app's projects/files/things-to-save (e.g. Kanban's project+board list, Models' saved-model picker).
2. **Middle: a chat pane** — an AI agent scoped to this app with **full CRUD tool access** over the app's data (create/read/update/delete, mirroring the Kanban/Models tool-executor pattern in `lib/kanbanTools.ts` / `lib/modelsTools.ts`) and the ability to call the **web_search** tool if it needs to.
3. **Right: the app's main content** — the actual working surface (board, catalog, editor, whatever the app is for).
This mirrors `KanbanSection.tsx` (library | `KanbanChatPane` | board) and `ModelsSection.tsx` (picker | `ModelsChatPane` | catalog). New apps should follow the same shell/engine split: a dedicated store (`use<App>Store.ts`), a dedicated agent engine (`use<App>Chat.ts`), and a dedicated toolset (`lib/<app>Tools.ts`) rather than reusing another app's.

---

## 🔴 Golden rules (do these every time)

1. **🔴 Branch-first workflow, then deploy — ALWAYS work on your own branch.** This repo is worked on by **several agents at once on the same working tree** (the in-app Code agent + multiple Claude Code sessions). Editing directly on `main` makes them clobber each other. So for EVERY new feature or fix:
   1. **Branch BEFORE editing** — one branch per feature/fix:
      ```bash
      git switch -c <slug>        # e.g. fix/token-gauge-cloud, feat/models-selected
      ```
      Never edit on `main` directly. If you started on `main` by mistake, `git switch -c <slug>` still carries your uncommitted work onto the new branch.
   2. **Do the work + commit to your branch** (checkpoint often — a peer's `git add -A` can otherwise sweep your uncommitted files into ITS commit; see the concurrent-edits note in Gotchas).
      **🔴 `WIP: commit uncommitted work before merge` commits have silently DROPPED shipped code from `main`.**
      Confirmed 2026-08-13: `d5640b5` landed the sub-agent stuck-loop detector (~365 lines in `useChat.ts`)
      *plus* its `src/code/turn/stuckLoop.test.ts`; a later merge kept the test and lost the implementation, so
      the test imported three symbols that existed nowhere in `src/`. Nothing failed loudly — the app still
      compiled, and back then tests were not type-checked. The same pattern left `recencyKey`'s test asserting a
      fallback the source had deliberately changed (`7b3292a`).
      **When a test fails here, it is as likely that the SOURCE was lost as that the test is stale — check
      whether the symbol still exists before assuming a stale expectation.** And note **`git log -S "<symbol>"`
      will NOT show you where code disappeared**: pickaxe skips merge commits by default, which is exactly where
      these losses happen. Walk the file's history instead:
      ```bash
      for c in $(git rev-list main -- <file>); do git show "$c:<file>" | grep -q "<symbol>" && echo "$c has it"; done
      ```
      and take the child of the last commit that still had it.
   3. **Land it — merge to `main`, fix conflicts, end up on `main`:**
      ```bash
      npx tsc --noEmit                                    # green first
      git switch main && git pull --ff-only origin main   # pick up peers' merged work
      git merge <slug>                                    # resolve conflicts, keep peers' code; delete the branch after
      git push origin main
      ```
   4. **THEN stop. Do NOT build or replace the installed app unless the user asks.**

      **🔴 The default delivery path is: land on `main` → cut a release when asked → the user clicks
      the Update button in ChatOSS.** A local `npm run tauri build` + `/Applications` swap is
      **opt-in**, not standing. The user rebuilds locally only when they want to *test* a change
      before a release — which they do for big or risky things, and not most of the time. If they
      haven't said so, pushing to `main` is where your job ends; ask before building if you genuinely
      can't tell.

      Practical consequences:
      - Don't burn 10+ minutes on a `tauri build` nobody asked for.
      - Don't swap `/Applications/ChatOSS.app` out from under the user mid-session — the swap has
        real side effects on the running instance (see the `.old` warning below).
      - "Verify in the packaged app" (rule 3) applies to changes the user asked you to test locally,
        and to release verification — it is not a licence to deploy on every commit.

      **Only when the user asks for a local test build**, build from `main` and use the rename dance
      (skip the build for docs-only changes — the binary is unchanged):
      ```bash
      # Cloud config (Supabase URL + anon key) is HARDCODED in src/lib/cloud.ts
      # since v0.5.3 — builds from clean worktrees and CI are cloud-capable with
      # no .env.local. (The original v0.5.3 was built in a worktree without the
      # gitignored .env.local and shipped "Cloud sign-in isn't available in this
      # build"; don't regress cloud.ts to env-only.) .env.local still overrides
      # for dev against a different Supabase project.
      # Updater signing is mandatory now (see "Cutting a release"): the build
      # signs ChatOSS.app.tar.gz, so these must be exported or the build fails.
      export TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.tauri/chatoss-updater.key)"
      export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
      CARGO_TARGET_DIR="$PWD/src-tauri/target" npm run tauri build
      
      # Reap the PREVIOUS deploy's leftover first (nothing is running from it now)
      rm -rf /Applications/ChatOSS.app.old
      # Rename existing app to bypass macOS execution lock, then copy the new one in
      mv /Applications/ChatOSS.app /Applications/ChatOSS.app.old
      ditto src-tauri/target/release/bundle/macos/ChatOSS.app /Applications/ChatOSS.app
      # 🔴 Do NOT `rm -rf /Applications/ChatOSS.app.old` here — see below.
      ```
      **🔴 Never simply `cp -R` or `rm -rf` the running app.** The user is always making updates from
      **inside** ChatOSS.app itself. macOS holds an exclusive write lock on the binary of a running app;
      if you just `cp -R` over it, the binary copy fails silently and the user is left running stale code.
      If you `rm -rf` the running app itself, ChatOSS crashes or breaks. Renaming the folder `mv ...old`
      preserves the lock on the running binary in the old location, allowing the fresh build to be copied
      into the `.app` path successfully.

      **🔴 Never `rm -rf` the `.old` bundle while ChatOSS is still running — it breaks ~/Documents for
      every shell the app spawns.** After the `mv`, the running process is backed on disk by
      `ChatOSS.app.old`. Delete that and the process has no resolvable code identity
      (`errSecCSUnsigned` / "Failed to copy signing info"), so macOS's System Policy check can no longer
      match it against its TCC grant for `~/Documents`. The kernel then denies `~/Documents` to the app
      **and to every process it spawns** — PTY shells get `EPERM` from `getcwd()`, so the zsh prompt
      renders `.` instead of the folder name and `git` fails with
      `fatal: Unable to read current working directory: Operation not permitted`.
      Confirmed 2026-09-16 (v1.26.5 deploy) from kernel
      `System Policy: zsh(pid) deny(1) file-read-data /Users/…/Documents` denials.
      **A relaunch does NOT fix it** — the identity, not the process, is what's broken; it clears only
      once the bundle's signature is re-validated. Leave `.old` on disk; the `rm -rf` at the *start* of
      the next deploy reaps it, when nothing is executing from it.

      Use `ditto`, not `cp -R`: it is Apple's supported way to copy a signed bundle and preserves the
      xattrs/ACLs the signature envelope depends on.

      Diagnosing a recurrence: `log show --last 30m --predicate 'eventMessage CONTAINS "System Policy:"'`
      — denials naming `~/Documents` confirm it. Note the TCC *record* still reads "allowed"
      (`authValue=2`), so checking Privacy & Security settings or `TCC.db` will mislead you.
   **🔴 Copy the bundle that was ACTUALLY built.** Cursor's shell sandbox may override Cargo's target
   directory to a cache under `/var/folders/.../cursor-sandbox-cache/.../cargo-target`; a plain
   `npm run tauri build` can therefore print a fresh bundle path there while
   `src-tauri/target/release/bundle/macos/ChatOSS.app` remains stale. This caused multiple “deployed”
   cloud fixes to appear ineffective (the 9:23 binary kept getting recopied). The explicit
   `CARGO_TARGET_DIR` above pins output to the documented workspace path. If the build log still reports
   another bundle path, copy the exact `ChatOSS.app` path printed by that build and verify the source
   binary's mtime before replacing `/Applications`.
   After installing a local test build, the user must **fully quit (⌘Q) and relaunch** — macOS keeps
   running the old binary otherwise. (No `Co-Authored-By` trailer — rule 5.)

   **Releases do not need any of this.** When the user just wants a release cut, follow "Cutting a
   release" below; they pick up the new version with the in-app **Update** button, which does its own
   download → verify → swap → restart. You do not touch `/Applications` for a release.
2. **🔴 Orchestrators: commit completed work batches promptly — never accumulate uncommitted work across sub-agent spawns.** Confirmed 2026-08-20: a long Orchestrate session left a large body of uncommitted work on the parent branch, and the worktree-merge engine then failed to merge sub-agent branches ("Your local changes to the following files would be overwritten by merge") — two sub-agent merges failed and had to be redone by hand. The rule: after each completed batch of work (a phase, a card, a sub-agent's merged result), `git add -A && git commit` on the parent branch BEFORE spawning the next sub-agents. A clean parent branch is a precondition for the worktree-merge engine.
3. **Verify in the packaged app, not just the browser.** The Vite dev server runs in Chrome; the real app is WKWebView. Drag-drop, window-drag, and streaming behave differently there (see Gotchas). Browser preview is fine for layout/logic; native behaviors need the built app.
3. **Default UIs to light mode.** The user dislikes dark mode. (Theme is Light/Dark/Auto in Settings; don't make dark the implicit default.)
4. **Type-check before building, and run the WHOLE test suite:**
   ```bash
   npx tsc --noEmit                                              # the build runs tsc too; this is faster feedback
   for f in $(find src -name "*.test.ts" | sort); do npx tsx "$f" || echo "FAIL $f"; done
   ```
   **🔴 Use `find src -name "*.test.ts"` — NOT `src/lib/*.test.ts src/code/*.test.ts`.** That commonly-quoted
   pair of globs silently skips `src/code/turn/*.test.ts` (~550 assertions, the Code engine's only dispatch
   harness). Three pre-existing failures once sat unnoticed purely because they were outside it. There is no
   test runner in this repo: each `*.test.ts` is standalone, run directly with `npx tsx`, using plain
   `node:assert/strict` or a local `ok()/eq()` helper, and ends in a `console.log` summary.
   **`node:assert` aborts a file on its FIRST failure**, so one stale assertion hides every later one in that
   file — after fixing one, re-run the file rather than assuming it is done.
   Test files ARE type-checked (the `exclude` for them was removed from `tsconfig.json`), which is what makes
   `tsc` catch a test importing a symbol that no longer exists (TS2459) or a fake context missing a member its
   handler now requires (TS2741). **Do not re-add that exclude** — those two classes go back to being invisible
   until someone runs the file by hand. What `tsc` still cannot catch is a wrong VALUE (a bad expected string, a
   hardcoded count); only running the suite finds those.
5. **Do NOT add any `Co-Authored-By` trailer to commit messages.** This project is no longer worked on with Claude — never append a `Co-Authored-By: Claude …` line (or any co-author trailer) to commits.
6. **Every Kanban feature must be agent-CRUD-able — automatically, without being asked.** Whenever you add or extend Kanban functionality (a new card field, a new entity, a new action), you MUST in the same change: (a) add the store mutations, (b) expose **full CRUD** to the Kanban agent as name-based tools in `lib/kanbanTools.ts` (create/read/update/delete as applicable), (c) surface it in `serializeBoard()` so the agent can SEE it, and (d) mention the verbs in `BOARD_TOOLS_HINT`. The user should never have to ask for agent support separately — a feature the user can do by hand but the agent can't is considered **incomplete**. (This is the "complete, orthogonal toolset" principle below, made a hard rule.)
7. **A conversation-thread UI feature added to one section belongs in all three, checked proactively — not after being asked again.** `ChatPanel.tsx` (Chat), `KanbanChatPane.tsx` (Kanban), and `CodeChatPane.tsx` (Code) render the same kind of transcript (markdown, code blocks, images, message actions) and deliberately duplicate shared UI rather than cross-import it (see the small-presentational-component convention under Gotchas — Lightbox, PlanChecklist, etc.). Whenever you add or change a transcript/message-level or composer-level UI feature in ONE of these three (a new button, a new affordance on a message, a new per-block action), before calling the task done: check whether the other two already have an equivalent spot for it, and if so, **port the change to both in the same turn** — do not wait to be asked separately per section. A feature the user gets in one chat surface but not the other two is **incomplete**, the same way an agent-inaccessible Kanban feature is incomplete under rule 6.
8. **🔴 Worktree completion policy — don't auto-land a worktree unless you're in auto mode.** When the agent is working **inside a worktree** (the Root shown to it IS a worktree, on its own branch) and its task is DONE:
   - **Default (NOT auto mode): do NOT automatically `git commit` / `git push`, do NOT create a local build, and do NOT cut a release.** Just do the task in the worktree and STOP. You may **suggest** merging the worktree (offer to call `merge_worktree`) so the user can decide what to do, but **wait for the user to tell you what they want before doing anything** — never merge, push, build, or release on your own initiative. The user decides how to land the work.
   - **Auto mode ONLY:** when the task is complete, automatically call `merge_worktree` to merge the finished worktree changes into the parent branch and return to the parent branch, then `leave_worktree` if needed so you end up on the parent branch. Still do NOT push to a remote or build a release unless the user explicitly asked for that.
   - **In BOTH cases:** if this task is tied to a Kanban card, **move that card from its current column (e.g. "In Progress") into the "In Review" column once the work is finished**, then report that you're done.
   - This mirrors and is reinforced by the `GIT_WORKTREE_HINT` in the Code system prompt (`src/code/projectContext.ts`), so the rule reaches the agent in the live system prompt, not just in this doc. The dedicated `merge_worktree` / `leave_worktree` tools are the ONLY way to finish/leave a worktree — never hand-roll `git worktree remove` / `git merge` / `git checkout` for those (see the worktree gotcha in the Code section).
9. **🔴 Every change must work on macOS, Windows, AND Linux — this is a cross-platform app.** ChatOSS ships signed builds for all three platforms (the release CI builds Windows + Linux; macOS is built + notarized locally). A change that only works on the dev machine's OS (macOS) is **incomplete** — it's a silent break for the other two platforms that CI won't catch (CI compiles but doesn't run the app). A 2026-08 audit found ~30 real Windows breaks (flashing console windows, Ollama start hanging forever, the worktree pruner force-deleting every worktree, agent file tools minting `/C:/proj` paths, MCP servers unable to launch). These are the recurring classes and the invariants that prevent them:
   - **Shell commands** — every string passed to `exec_command` (`main.rs`) or `agent_exec` (`pty.rs`) runs under `cmd /C` on Windows and `sh -c` / `$SHELL -lc` elsewhere. POSIX tools do not exist in cmd. Branch on `detectPlatform()` (`src/lib/desktop.ts`) and translate:

     | task | macOS/Linux | Windows (cmd) |
     |---|---|---|
     | find a binary | `command -v x` / `which x` | `where x` |
     | read a file | `cat f` | `type f` — a cmd builtin, wants **backslash** paths (`toWindowsSep`) |
     | list / search | `ls`, `grep` | `dir /b`, `findstr` (crippled regex: no `\|`, no `+`) |
     | who listens on a port | `lsof -nP -iTCP` (prints process names) | `netstat -ano` + `tasklist /FO CSV /NH` joined by PID — netstat prints a PID, never a name, and the state word is **localized** (`ABHÖREN`, `ESCUCHAR`): match the foreign address `0.0.0.0:0`, never the word `LISTENING` |
     | discard stderr | `2>/dev/null` | `2>nul` |
     | env vars | `$HOME`, `$VAR`, `~` | `%USERPROFILE%`, `%VAR%` — cmd expands **nothing else**: no `~`, no `$VAR` |
     | quoting | single quotes | double quotes (`""` escapes) — single quotes are LITERAL in cmd; this broke composer URL-fetch and `branchExists`. Use `shellQuoteForPlatform` (`WorktreesPage.tsx`) |
     | RAM / free disk | `sysctl` / `df` | PowerShell (CIM / `DriveInfo`) — `wmic` is REMOVED on Win11 24H2 and `dir`'s "bytes free" line is localized |
     | spawn a package CLI from a Node script | `node_modules/.bin/tool` works | NEVER `node_modules/.bin/tool` with `shell:true` — cmd reads the forward slash in the command position as a switch (`'node_modules' is not recognized`, caught by windows-check) → `spawn(process.execPath, [join('node_modules','vite','bin','vite.js'), …])`, no shell (`scripts/prod-parity-repro.mjs`). `npm`/`npx` themselves still need `shell:true` (PATHEXT resolves their `.cmd` shims) |
   - **Never start a long-lived process through `exec_command`** — its `.output()` blocks until stdout EOF, so `ollama serve` hangs the promise forever (even via `start /B`, whose child inherits the captured handles). Use the **`spawn_detached`** command (null stdio, `%VAR%` expansion, no console) — see `startOllama` in `desktop.ts`.
   - **Every Rust `Command` spawn must set CREATE_NO_WINDOW on Windows** or it flashes (or, for long-lived children like MCP servers, permanently parks) a black console over the GUI: `#[cfg(target_os = "windows")] use std::os::windows::process::CommandExt;` + `#[cfg(target_os = "windows")] cmd.creation_flags(0x0800_0000);` before spawn/output. Compile-time `#[cfg]`, never runtime `cfg!` — `creation_flags` doesn't compile on macOS. Every existing spawn site is flagged; keep new ones flagged.
   - **Windows programs aren't always `.exe`** — `Command::new("npx")` fails there: npm/pnpm/yarn ship `.cmd` shims that Rust's resolver skips. Resolve via PATH+PATHEXT first (`resolve_program` in `mcp.rs`). PATH's separator is `;` (not `:`) and the home var is `USERPROFILE` (not `HOME`) — see `augmented_path` for the branch shape.
   - **Path strings** — the SAME location arrives spelled `C:\proj\…` (Rust PathBuf, folder dialog, drag-drop) and `C:/proj/…` (git porcelain). NEVER `.split('/')`, compare with `===`, or prepend `/` on an OS path — use **`src/lib/paths.ts`** (`toPosix`, `baseName`, `dirName`, `samePath`, `pathKey`, `isAbsolutePath`, `driveOf`). The worktree auto-prune force-deleted EVERY worktree on Windows because `c.worktreePath === wt.path` never matched across the two spellings. On the Rust side, route every `fs::canonicalize` through **`simplify_path`** (`main.rs`) — Windows canonicalize returns `\\?\C:\…`, which Git-for-Windows misparses and the UI must never display. Then test containment with **`path_within`** (`main.rs`), never a bare `starts_with`: dunce KEEPS `\\?\` on a path past MAX_PATH (260), a reserved name (`con.ts`) or a trailing dot, so a deep file under a simplified root comes back verbatim — until 2026-12-11 every confined read/write/replace of such a path was "Access denied … outside the open project folder" on Windows. A test that calls a command's inner function must build its root the way the command does (`canonical_project_root`): a bare `fs::canonicalize` root is verbatim on Windows, which no real root is — that alone kept `windows-check` red for days (the `code_search` replace tests).
   - **Path assumptions** — Unix paths (`/Applications`, `/opt/homebrew`, `~/.config`) don't exist on Windows (`%APPDATA%`, `%LOCALAPPDATA%`, `C:\Program Files`). Probing both is fine; hardcoding one is a bug. GUI apps launch with a minimal PATH on BOTH macOS and Windows — probe known install dirs by absolute path (see `detectOllamaInstalled`).
   - **The webview is WKWebView only on macOS** — Windows is WebView2 (Chromium), Linux is WebKitGTK. Gate OS-specific behavior on `detectPlatform()`, never on "is Tauri": `main.tsx` stamps `platform-<os>` on `<html>` alongside `.tauri`, and the traffic-light CSS insets key on `.tauri.platform-macos` (keying on `.tauri` alone indented every Windows titlebar 88–168px under a native title bar). `main.tsx` also suppresses WebView2's browser accelerator keys (Ctrl+R/F5 reload silently bypasses the quit-flush handshake = data loss) and the native Chromium context menu outside editable fields — do not remove those guards.
   - **Custom URL schemes / deep links** — `chatoss://` is registered in `Info.plist` on macOS (build-time), but on Linux + Windows it needs `app.deep_link().register_all()` at runtime (in `main.rs` setup) + the `tauri-plugin-single-instance` plugin to route the URL to the running instance. Any change to the deep-link or auth flow must keep all three platforms working.
   - **`#[cfg]` code only compiles on the target OS** — a `#[cfg(target_os = "windows")]` block is NEVER compiled on a macOS dev machine, so a missing import or typo inside it is invisible locally (the v0.9.0 `use std::fs;` miss). Mentally compile BOTH branches, then run the windows-check workflow (below) before shipping.
   - **A Windows checkout is CRLF.** CI's git converts line endings, so a Rust test that `include_str!`s its own source and splits on `"\n}\n"` (or any multi-line needle) finds nothing on Windows and fails ONLY there — three of the 2026-09-22 Launch guards did (142 passed, 3 failed on `windows-check`). Normalise first (`launch.rs`'s `launch_source()` does `.replace("\r\n", "\n")`), and check a new guard locally against a CRLF copy of the file. A shell-escaped `\r\n` inside a string literal is text, not a line ending, so it is unaffected. **Real-git tests too:** Git for Windows (and the `windows-check` runner) sets `core.autocrlf=true`, so in a temp repo every file git checks out (merge, `restore`) is CRLF — pin `core.autocrlf=false` + `core.eol=lf` in the test repo (`source_control_git_tests::temp_repo`). Reproduce it on the Mac with `XDG_CONFIG_HOME=<dir holding git/config: autocrlf = true>`; `GIT_CONFIG_GLOBAL` needs git ≥ 2.32, and the Mac's `/usr/local/bin/git` is 2.23, which silently ignores it.
   - **Tell the model what OS it's on.** The Code agent's system context carries a `Host OS:` line (`projectContext.ts`) so it writes cmd commands on Windows; the sub-agent allowlist (`commandAllowlist.ts`) and the risky-command gate (`commandSafety.ts`) both cover the Windows command set (`dir`/`type`/`findstr`/`where`; `del`/`rd`/`taskkill`/`format`/`reg`/PowerShell). When you add a command class to any one of these three, update the other two.
   - **Verification** — this Mac **cannot** cross-compile-check the Rust for Windows (`ring`'s C build needs the Windows SDK), so the fast gate is CI: `gh workflow run windows-check.yml` (`.github/workflows/windows-check.yml` — tsc + `cargo check` + `cargo test` on windows-latest, ~5 min; also runs weekly). Run it after touching `src-tauri/`, shell-command strings, or path handling. Full Windows installers build in `release.yml` at release time.
   - **Known Windows gaps (accepted, documented):** no Authenticode code signing yet — Windows users see SmartScreen "unknown publisher" until an OV/EV cert or Azure Trusted Signing is bought and wired into `bundle.windows` + CI (the updater's minisign key is NOT code signing); the NSIS installer uses the default `downloadBootstrapper` WebView2 mode (needs internet at install time); the native menu-bar ordering on Windows is slightly off (View/Apps land after Help — cosmetic, everything reachable); `.aip` files have no double-click file association on any platform.
10. **🔴 Git practices — default branch is "main", and the orchestrator does git itself.**
   - **Default branch is "main" (not "master").** GitHub's default for new repos has been "main" since October 2020, and `git init` still defaults to "master" unless `init.defaultBranch` is set. When creating a NEW git repository, always use `git init -b main` (if `-b` isn't supported: `git init` then `git branch -M main`). Never use "master" as the default branch name. The global config `git config --global init.defaultBranch main` covers new repos created outside the app.
   - **The orchestrator handles git init / commit / push directly.** Git operations (`git init`, `git add`, `git commit`, `git push`, `gh repo create`, release/tag tooling) are **orchestrator-level tasks**, NOT sub-agent tasks. The orchestrator (Code Orchestrate mode and Create mode) CAN and SHOULD run these ITSELF directly via `run_command` — do NOT delegate `git init` / `git commit` / `git push` to a sub-agent. This is why the orchestration prompts' "ALL edits must be sub-agents" rule carves out git as an explicit exception (see `ORCHESTRATE_AGENT_INSTRUCTION` + `ORCHESTRATE_MODE_HINT` in `src/code/projectContext.ts`).
   - **🔴 Git branch setup is orchestrator work, never sub-agent work.** When the user asks the orchestrator to "git pull main to make sure you're up to date, then create a new branch to do this work on", the ORCHESTRATOR does that itself with `run_command` — `git pull`, `git checkout -b <branch>`, `git init`, etc. It must NEVER spawn a sub-agent for git plumbing / branch setup. The orchestrator pulls main and creates the working branch itself, THEN spawns sub-agents for the actual code changes / feature implementation / bug fixes on that branch. Sub-agents are for CODE CHANGES, not git operations. The first-action gate in `useChat.ts` (`isOrchestratorMutatingCall`) deliberately lets git/gh commands through pre-spawn so the orchestrator CAN do its own branch/repo setup — only destructive git (force-push, `reset --hard`, `branch -D`, `clean`) stays blocked.
   - **Use `gh repo create` for new GitHub repos; push to "main".** `gh repo create <name> --source=. --push` creates the repo and pushes the current branch; ensure that branch is "main".

11. **🔴 New Tauri managed state MUST be `.manage()`d in `main.rs` in the SAME change that adds it — an unregistered state type is an instant, total launch crash, not a degraded feature.** This shipped: `chatoss launch` (v1.13.0) added `launch::LaunchServerState` and a `start_launch_server(app)` bootstrap that did `app.state::<LaunchServerState>()`, but **nobody added the `.manage()` line**. `Manager::state::<T>()` **panics** when `T` was never managed (`state() called before manage() for …`, `tauri/src/lib.rs:734`), and — the part that makes this catastrophic — **Tauri runs the `setup` hook inside macOS's `applicationDidFinishLaunching:`, an `extern "C"` ObjC callback that a Rust panic CANNOT unwind out of**, so the panic becomes `panic_cannot_unwind` → `abort()`. Result: v1.13.0 – v1.14.1 died with `SIGABRT` a second or two after launch, for **every** macOS user who updated. Fixed in v1.14.2.

   The invariants — apply all four whenever you add state, a `setup` step, or a command that takes `tauri::State<T>`:
   - **Register it in the same commit.** Adding `pub struct FooState` + a `tauri::State<FooState>` consumer without the matching `.manage(module::FooState::default())` in `main.rs`'s builder chain is an **incomplete change**, exactly like an agent-inaccessible Kanban feature (rule 6). Grep before you finish:
     ```bash
     # Every type used as Tauri state must appear in a .manage(...) call in main.rs.
     # Must print NOTHING. Anything listed is unmanaged → the app aborts at launch.
     for T in $(grep -rhoE "State<[^>]+>" src-tauri/src/*.rs \
                | sed -E "s/State<//; s/>$//; s/^'[a-z_]+,[[:space:]]*//; s/.*:://" | sort -u); do
       grep -q "\.manage(.*$T" src-tauri/src/main.rs || echo "UNMANAGED: $T"
     done
     ```
     (Verified against the v1.14.1 tree: it prints `UNMANAGED: LaunchServerState` there and nothing on v1.14.2.)
   - **In `setup` (and anything it calls), use `try_state::<T>()`, never `state::<T>()`.** `setup` is the one place where a panic is unrecoverable and invisible. `start_launch_server` now uses `try_state` + a self-registering fallback so a dropped `.manage()` can never abort launch again. Same rule for any `unwrap()`/`expect()`/indexing you're tempted to put in `setup` — make it a logged early return.
   - **Guard it with a test.** `launch::tests::main_rs_manages_launch_server_state` `include_str!`s `main.rs` and asserts a `.manage(` line mentions the type; `start_launch_server_never_uses_panicking_state` asserts the bootstrap stays on `try_state`. Copy that pair for new state. **Verify a new guard actually fails without the fix** (comment the `.manage()` line out, run the test, restore) — a check that cannot fail is not a check.
   - **A crash-on-launch report is diagnosed by RUNNING THE BINARY, not by reading the stack.** The macOS `.ips` report for this bug named only `tao::…::did_finish_launching` + `abort()` — the Rust panic **message is on stderr, which LaunchServices discards**, so the report looks like a tao/Tauri bug and says nothing about your code. What actually works, in order:
     ```bash
     # 1. Run the shipped binary straight from the bundle — stderr is visible, and the
     #    panic message + location print in full. Wait 10s+: setup does DB/migration work
     #    first, so the panic can be SECONDS late — killing early looks like a clean launch.
     /Applications/ChatOSS.app/Contents/MacOS/chat-oss
     # 2. Confirm you're debugging the shipped code (crash-report slice_uuid == binary UUID):
     dwarfdump --uuid /Applications/ChatOSS.app/Contents/MacOS/chat-oss
     python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['slice_uuid'])" ~/Library/Logs/DiagnosticReports/chat-oss-*.ips
     # 3. Need a debugger? A Developer-ID/hardened-runtime app REFUSES lldb attach. Re-sign a
     #    COPY ad-hoc with get-task-allow (same code, now debuggable) instead of rebuilding.
     ```
     Corollary: **`panic_cannot_unwind` in an ObjC/`extern "C"` frame always means "a normal Rust panic happened somewhere inside, and its message went to stderr."** Go get stderr; don't try to reason the cause out of the frames.
12. **🔴 Anything ChatOSS — or an agent it runs — creates on the user's disk needs an OWNER, an EXPIRY and a VISIBLE SIZE. "Create and forget" is a bug.** 2026-12, from a user's machine: ~36 GB of junk accumulated in ONE project — `tmp/scratch` full of xcodebuild DerivedData / `.xcresult` bundles / simulator logs, `.chatoss/worktrees/pr-<n>-review` checkouts (some nested inside other worktrees), stacked worktrees, other tools' `.claude/worktrees/agent-*` and `.cursor/worktrees`, and a 220 KB `MEMORY.md`. No single bug did it; every item was the same omission — the code that CREATED it had no code that RETIRED it, and nothing ever showed how big it had become. The invariants (full detail: "Worktree lifecycle cleanup", "PR Review mode", "Durable-execution tools"):
    - **Every creator has a retirer, and the owner is stated.** Worktrees → the janitor (`worktreeJanitor.ts`, only under `.chatoss/worktrees`); review checkouts → leases (`lib/reviewCheckouts.ts`) + the janitor; scratch → `pruneScratchForProject`; MEMORY.md → `trimMemoryForContext`. If you add a place ChatOSS writes (a cache dir, a download folder, a temp repo), add its retirement in the SAME change.
    - **A deletion is conservative, stated, and leaves evidence.** Only what ChatOSS provably made (path ownership — never a name guess); non-forced git by default; a user-visible cleanup lists each removal with its size and reason BEFORE it happens; a deleted branch's tip sha is recorded. "Merged" must include a GitHub **squash** merge, not just ancestry.
    - **Advice to agents must not invite the leak.** "Intermediate artifacts" became DerivedData. A hint that promises expiry is built from the enforcing code's constants; it says what does NOT belong and where it goes instead.
    - **Keep what is worth keeping where it cannot expire.** `tmp/scratch` is throwaway by design (21 idle days). A repro or verification harness worth re-running goes in the tracked `scripts/harness/` (its README lists each one and how to run it) — never left in scratch, and never with real user data or build output. Run them from anywhere in the repo; they find the root from their own location and pin a browser with `CHROMIUM_BIN`.
    - **The user can SEE the size.** The Worktrees page lists every worktree (detached, review, and other tools') with its size; a size walk is bounded in time (`≥`), never an unbounded blocking scan.

---

## Build / run / verify

- **🔴 FIRST, in any fresh session (and after any `npm install`/`npm ci`): `bash scripts/build-doctor.sh`.**
  This machine runs MULTIPLE Node installs with DIFFERENT CPU architectures depending on the
  shell (nvm v24/v22 = arm64; nvm v12 and `/usr/local/bin/node` = Intel x64) — so NEVER assume
  the arch: check `node -p process.arch`, not `uname -m`. esbuild (behind `npx tsx`) and
  `@tauri-apps/cli` each load a native package that must match the RUNNING node, and a plain
  npm install keeps only the current node's arch — node_modules flip-flops with whichever
  agent/shell installed last, and the loser gets `MODULE_NOT_FOUND` inside `@tauri-apps/cli`
  (instant exit 1, no explanation) or esbuild's "installed for another platform" error. The
  doctor makes the toolchain **arch-proof** by installing BOTH `darwin-arm64` and `darwin-x64`
  variants (fresh `NPM_CONFIG_CACHE` — the default cache is arch-poisoned; `--force` — npm
  refuses cross-arch installs otherwise, which is why "just npm install the other arch"
  fails). It is idempotent, <2s when healthy, and runs AUTOMATICALLY before every
  `npm run tauri …` via the `pretauri` script — so builds self-heal; run it by hand before a
  `npx tsx` test pass. Do NOT hand-install a single-arch native package anymore; that just
  re-arms the coin flip for the next session.
- **`tsx` is a local devDependency — `npx tsx` uses the PROJECT's esbuild, not the npx cache.**
  `tsx` is pinned in `devDependencies` (`~4.20.6`) so `npx tsx` / `./node_modules/.bin/tsx`
  resolves to `node_modules/tsx`, whose esbuild dependency dedupes onto the project's
  TOP-LEVEL `node_modules/esbuild` — the exact package build-doctor.sh makes arch-proof. So
  after `bash scripts/build-doctor.sh`, `npx tsx` runs under ANY node on this machine (arm64
  or x64) with no nvm PATH juggling. **Keep it that way: tsx's esbuild range must stay
  satisfied by the top-level esbuild** (tsx 4.20.x needs `~0.25.0`; the project's esbuild is
  0.25.x). If you bump tsx to a version that wants a NEWER esbuild (4.21+ wants ~0.27, 4.22+
  wants ~0.28), npm nests a single-arch esbuild under `node_modules/tsx/node_modules/esbuild`
  that the doctor does NOT cover — the arch coin flip is back. (The old failure: `npx tsx`
  fell through to the npx cache's tsx, which bundles ONE arch of esbuild and dies with "You
  installed esbuild for macOS-arm64 but the current machine is x64".)
- `npx tsc --noEmit` — type-check. There's no test *runner*; the suite is a set of standalone
  `*.test.ts` files run directly with `npx tsx` (plain `node:assert/strict`, each ending in a
  `console.log` summary). Run them all:
  `for f in $(find src -name "*.test.ts" | sort); do npx tsx "$f" || echo "FAIL $f"; done`
  (`*.test.ts` is excluded from the build tsconfig, so tests never break `tsc && vite build`.)
  **`npx tsx` needs no nvm PATH juggling anymore** — tsx is a local devDependency (see above),
  so after `bash scripts/build-doctor.sh` it runs under ANY node on this machine (arm64 or
  x64). Fallback if tsx is ever missing from node_modules (fresh clone before `npm install`):
  `PATH="$HOME/.nvm/versions/node/v24.18.0/bin:$PATH" npx --yes tsx <file>`.
- `CARGO_TARGET_DIR="$PWD/src-tauri/target" npm run tauri build` — production bundle (runs `tsc && vite
  build`, then Rust) pinned to the workspace target so the documented deploy copy cannot pick up a stale
  bundle. ~30–60s. **Requires the updater signing env** (`TAURI_SIGNING_PRIVATE_KEY` +
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` — see golden rule #1 / "Cutting a release") or it fails while
  signing `.app.tar.gz`. **Always capture the failure tail** — run long builds as
  `… 2>&1 | tail -n 120` (or `tee` to a log): a swallowed error message costs a full rebuild
  just to read it.
- **A LOCAL build is Developer-ID signed but NOT notarized — `spctl -a -t exec` will say
  "rejected / Unnotarized Developer ID", and that is FINE.** Notarization only happens on the
  release path (`--target universal-apple-darwin` with the `APPLE_*` env). A locally built app
  copied to `/Applications` carries no `com.apple.quarantine` attribute, so Gatekeeper never
  gates it and it launches normally. Do NOT "fix" a local build because spctl rejects it — the
  real health checks for a local deploy are `codesign --verify --deep --strict` and the app
  actually launching. The spctl/notarization checks in "Cutting a release" apply to RELEASE
  artifacts (the DMG + updater tarball), which users download and which therefore ARE
  quarantined.
- `npm run dev` — Vite dev server in a **browser** (no Tauri APIs, no WKWebView). Good for layout/logic only.
- `npm run tauri -- dev` — the real desktop app in dev mode.
- Quick logic checks without a model: `npx tsx <file>` works (tsx is a local devDependency — no auto-install, no arch coin flip) — see how the Kanban tool executor was unit-tested by mocking the store.
- **🔴 `import.meta.env` must never be read bare at module scope — it makes the module unloadable
  outside Vite (and takes every importer down with it).** `import.meta.env` exists only inside a Vite
  build/dev server; in a bare node/tsx process it is `undefined`, so a top-level
  `import.meta.env.VITE_FOO` **throws at module load**. `cloud.ts` did exactly that, and because
  `ollama.ts` **value**-imports `cloud.ts`, the failure cascaded: `ollama.ts`, `webTools.ts`, and
  `kanbanTools.ts` were all untestable with `npx tsx` (only modules doing pure *type* imports from
  `ollama.ts` still loaded — which is why `codeToolSchemas.test.ts` always passed). Fixed by wrapping
  each read in a closure + `try/catch` (`viteEnvVar` in `cloud.ts`); outside Vite it returns `''` and
  the hardcoded production Supabase pair takes over. **The literal text
  `import.meta.env.VITE_SUPABASE_URL` must stay intact inside that closure** — that exact member
  expression is what Vite statically substitutes. Routing it through a variable
  (`const e = import.meta.env; e.VITE_…`) or optional-chaining `.env?.` defeats the substitution and
  silently drops the dev override. Verify a change here by building with a sentinel `.env.local` and
  grepping `dist/assets/index-*.js` for the sentinel — `tsc` cannot catch this.
- **`scripts/native-smoke.sh` — the native-surfaces test loop:** `tsc` → `npm run tauri build` (updater-signed, **not** notarized, ~1 min) → install to `/Applications` via the rename dance → package `dev/native-selftest.aip`. **Build + install ONLY — it never tags/publishes/mirrors a release.** Handles the arm64/x64 CLI mismatch automatically (retries once with the matching `@tauri-apps/cli-darwin-arm64`). Use it for every native increment, then ⌘Q + relaunch and drag `dev/native-selftest.aip` onto the Apps app. The self-test app (`dev/native-selftest/`) reports PASS/FAIL per capability and grows one check as each native capability ships. See `docs/native-surfaces-phase0-trust-model.md` §4.

### 🔴 Cutting a release + the in-app Update button — REAL self-update (Tauri updater)

**⚠️ Unverified exposure — the updater does the same bundle swap the local dance does.** Read
`tauri-plugin-updater` 2.10.1 `src/updater.rs::install_inner` (macOS): it `rename`s the running
`/Applications/ChatOSS.app` into a `tempfile::TempDir`, moves the new bundle into place, and that
`TempDir` **deletes the old bundle when it drops**. That is structurally the same
rename-then-delete that cost the running instance its code identity — and with it `~/Documents`
access for every shell it spawns — after the 2026-09-16 v1.26.5 local deploy (golden rule #1 step 4).
The updater restarts the app within seconds rather than leaving it running for minutes, which is
probably why this has never been reported via the Update button; but a freshly relaunched instance
WAS denied for ~3 minutes in the 2026-09-16 incident, so quick restart is **not** proof of immunity.
This has not been observed or reproduced through the updater — treat it as a thing to watch, not a
known bug. After an Update-button install, if the Code terminal's zsh prompt shows `.` instead of the
folder name, it is this: confirm with
`log show --last 15m --predicate 'eventMessage CONTAINS "System Policy:"' | grep Documents`.

**🔴🔴 THE IRON RULES OF RELEASING — written in the ashes of v1.7.3 (2026-08-06), when a
minisign-SIGNED 29-byte `ChatOSS.app.tar.gz` (an empty gzip, tar'd from a stale/empty path and
signed without looking) was uploaded and mirrored. The updater verified the signature — a
signature proves WHO made a file, never that the file is GOOD — extracted an empty tar, and
DESTROYED every macOS install that updated. Recovery was `install.sh` per machine. Every rule
below exists because skipping it that day broke real users:**
1. **A signature is an attestation. NEVER sign or upload an artifact you have not just
   verified** — size (installers are megabytes; `wc -c` it), structure (`tar -tzf` shows
   `ChatOSS.app/`), and version (Info.plist matches `$V`). Step 7 is BLOCKING.
2. **Upload from the exact paths the build JUST printed**, with `CARGO_TARGET_DIR` pinned. A
   stale path from a previous/other-sandbox build is how you tar an empty directory. If
   `ls -la` at the path shows an old mtime or a tiny size, you are looking at the wrong file.
3. **The release is not done until Step 11 passes AGAINST THE PUBLIC CHANNEL** — including
   asset SIZES and a fresh download + extract of the darwin tarball. Never assume
   private == public, or that "the workflow succeeded" means the bytes are right.
4. **An updater artifact found bad AFTER publishing gets repaired in place** (clobber the
   asset + rewrite the manifest signatures — updater.json AND the release-asset latest.json,
   on BOTH repos), **then decide with the owner whether a patch version above it is also
   needed.** Default to offering one; it's only skippable when the in-place fix has been
   LIVE-VERIFIED (a real machine on an older version in-app-updates to the repaired version
   successfully). v1.7.3: repaired in place, live-verified via a 1.7.1 → 1.7.3 update, and
   the owner cancelled the planned v1.7.4 — note that mac users bricked by the bad artifact
   can never be reached by ANY manifest change (their app doesn't launch); only
   `install.sh` / a fresh DMG recovers them, so the release notes must carry that.
5. **The updater has no rollback and trusts the manifest completely.** Whatever updater.json
   points at, users install, and a broken install cannot self-repair (the app no longer
   opens) — treat every byte on the public channel as production-critical, because it is.
The in-app Update flow is a **real Tauri v2 auto-update** (0.4.2+): the dock's Update button
(`AppDock.tsx`, driven by `lib/updateCheck.ts` + `useUpdateCheck.ts`) uses `@tauri-apps/plugin-updater`
`check()` against a signed **`updater.json`** manifest on the PUBLIC channel repo
**`pagecow/chat-oss-releases`**; when a newer `version` is out the button appears, and clicking it
`downloadAndInstall()`s the signed artifact in place (live % progress ring) then `relaunch()`s
(`@tauri-apps/plugin-process`) into the new version. No browser, no drag-to-`/Applications`. **Live
detection:** re-checks on window **focus** (throttled ~45s — WKWebView throttles timers, so focus is the
reliable nudge) + a ~20-min interval, so an open app surfaces the button within minutes of a publish.
Signing keypair: private key at `~/.tauri/chatoss-updater.key` (never committed), public key in
`tauri.conf.json` → `plugins.updater.pubkey`; artifacts are minisign-signed at build time and the app
verifies the `.sig` before installing.
- **🔴 EVERY release ships a UNIVERSAL macOS build — `--target universal-apple-darwin` — never an
  arch-only Mac build.** One binary, runs natively on Apple Silicon AND Intel Macs. `publish-releases.yml`
  detects the universal Mach-O and registers the single `ChatOSS.app.tar.gz` under **both**
  `darwin-aarch64` and `darwin-x86_64` (same `url` + `signature`), so Intel + Apple Silicon users both
  self-update. If you ship an arm64-only build, Intel Mac users can install from the DMG but can NEVER
  in-app-update (no `darwin-x86_64` key), and an x64-only build strands Apple Silicon — either way you
  silently break half your Mac install base. **Before announcing any release, verify `updater.json` has
  all FOUR platform keys signed: `darwin-aarch64`, `darwin-x86_64`, `windows-x86_64`, `linux-x86_64`.**
  The `curl -fsSL https://chatoss.ai/install.sh | sh` installer prefers `_universal.dmg` on every Mac, so
  a universal release is what both install paths expect. See RELEASE.md "Cutting a release" for the exact
  commands.
- **README's Install section = the two website one-liners only** (owner decision 2026-12-16: the old
  multi-line `curl … | grep -o …` and `Invoke-RestMethod` snippets looked weird). It shows
  `curl -fsSL https://chatoss.ai/install.sh | sh` (macOS/Linux) and `irm https://chatoss.ai/install.ps1 | iex`
  (Windows) — the same commands as chatoss.ai/download — so don't bring the long snippets back. Those scripts
  live in the **website repo** (`chat-oss-web-app/public/install.sh` + `install.ps1`) and pick the release asset
  by FILENAME — `_universal.dmg` (macOS), `_amd64.AppImage` (Linux x86_64), the first `.exe`/`.msi` (Windows) —
  so renaming a release asset means updating them there, not the README.
  The README's opening paragraph is likewise just the tagline, license and stack (same day, same reason) —
  keep marketing sentences out of it; the "What's inside" list below carries the detail.
- **Versioning convention** — Semantic versioning `MAJOR.MINOR.PATCH`, all under major `1`. Keep `MAJOR` at `1` indefinitely (until a future architecture-breaking generation). Use `MINOR` as the monotonically increasing release count — every new release bumps `MINOR` by 1. Use `PATCH` for hotfixes/rebuilds of the same release. Start at `1.0.0`. Example: `1.0.0` → `1.1.0` → `1.2.0` → `1.3.0` → ... → `1.100.0` → ... If a release needs a same-day hotfix: `1.5.0` → `1.5.1`. This lets us ship hundreds of releases while staying "version 1."

- **🔴 AI agents: cut the WHOLE release yourself — complete release checklist.** Every credential the
  release needs is already configured on THIS machine, so an agent completes the entire thing unattended
  (build → sign → notarize → attach → publish → mirror → verify). Do NOT stop and "hand off the Mac steps."
  Follow these steps IN ORDER. The release is NOT complete until step 11 (verify) passes.

  **Credentials on this machine:**
  - **Updater signing key**: `~/.tauri/chatoss-updater.key` (empty password; also exported by `~/.zshrc`).
  - **Apple notarization**: an app-specific password in the login keychain as item **`ChatOSS-notarization`**
    (account `YOUR_APPLE_ID`, team `Q66FQ33N96`), plus a `notarytool` profile **`chatoss-notary`** for
    stapling the DMG; `~/.zshrc` also exports `APPLE_ID`/`APPLE_TEAM_ID`/`APPLE_PASSWORD`.
  - **🔴 The Bash-tool shell does NOT reliably source `~/.zshrc`, so EXPORT the creds explicitly** (step 4)
    instead of assuming they're already in the env.

  **Two owner secrets on the `pagecow/chat-oss` repo (PUBLIC since 2026-12-16 — secrets stay hidden) are REQUIRED** (Settings → Secrets and
  variables → Actions); the CI pipeline can't ship self-updates without them:
  1. **`RELEASES_REPO_TOKEN`** — fine-grained PAT with `Contents: write` on `pagecow/chat-oss-releases`
     (or a classic PAT with `repo`). Cross-repo mirror; the built-in token can't write cross-repo.
  2. **`TAURI_SIGNING_PRIVATE_KEY`** — the contents of `~/.tauri/chatoss-updater.key` (updater signing so
     CI's Windows/Linux artifacts get a `.sig`). `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` = empty.

  **Versioning convention** — Semantic versioning `MAJOR.MINOR.PATCH`, all under major `1`. Keep `MAJOR`
  at `1` indefinitely. Use `MINOR` as the monotonically increasing release count. Use `PATCH` for
  hotfixes/rebuilds of the same release. Example: `1.0.0` → `1.1.0` → `1.2.0` → `1.7.3`. If a release
  needs a same-day hotfix: `1.5.0` → `1.5.1`.

  ---

  ### Step 1 — Bump version
  Bump the version in 3 files, then sync the lockfile:
  ```bash
  V=1.7.3    # set to the version being released
  sed -i '' "s/\"$OLD_V\"/\"$V\"/" package.json src-tauri/tauri.conf.json
  sed -i '' "s/version = \"$OLD_V\"/version = \"$V\"/" src-tauri/Cargo.toml
  cd src-tauri && cargo update -p chat-oss && cd ..
  git add -A && git commit -m "Bump version to $V"
  git push origin main
  ```

  ### Step 2 — Tag and push (triggers Windows + Linux CI)
  ```bash
  git tag "v$V" && git push origin "v$V"
  ```
  The tag push starts `release.yml` which builds Windows (.exe, .msi) + Linux (.AppImage, .deb, .rpm) and
  creates a DRAFT release in the source repo (`pagecow/chat-oss`, public — a draft is visible to collaborators only).

  ### Step 3 — Wait for CI to finish
  ```bash
  gh run list --workflow=release.yml --limit 1
  # then watch the run ID:
  gh run watch <RUN_ID> --exit-status
  ```
  Wait for BOTH Windows and Linux jobs to succeed. The release will be a DRAFT at this point.

  ### Step 4 — Export credentials (the Bash tool does NOT source ~/.zshrc)
  ```bash
  export V=1.7.3    # the version being released
  export TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.tauri/chatoss-updater.key)" TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
  export APPLE_ID="YOUR_APPLE_ID" APPLE_TEAM_ID="Q66FQ33N96"
  export APPLE_PASSWORD="$(security find-generic-password -s 'ChatOSS-notarization' -a 'YOUR_APPLE_ID' -w)"
  ```

  ### Step 5 — Build macOS universal (10-15 min)
  ```bash
  # 🔴 UNIVERSAL Mac build — one binary for Apple Silicon + Intel. This is the release standard;
  # never ship an arch-only Mac build, or one Mac architecture can't install/update.
  # Requires: rustup target add aarch64-apple-darwin x86_64-apple-darwin (already installed here).
  # (the pretauri hook auto-runs scripts/build-doctor.sh first — arch-proofs esbuild/tauri-cli
  # for whichever node this shell resolved; capture output so a failure shows its cause)
  npm run tauri build -- --target universal-apple-darwin 2>&1 | tail -n 120   # auto-signs + auto-NOTARIZES the .app
  ```

  ### Step 6 — Notarize + staple the DMG
  ```bash
  DMG="src-tauri/target/universal-apple-darwin/release/bundle/dmg/ChatOSS_${V}_universal.dmg"
  # Try keychain profile first; fall back to explicit credentials if it fails:
  xcrun notarytool submit "$DMG" --keychain-profile chatoss-notary --wait \
    || xcrun notarytool submit "$DMG" --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID" --wait
  xcrun stapler staple "$DMG"
  ```

  ### Step 7 — Verify the macOS build 🔴 BLOCKING — every line must succeed before Step 8
  Skipping this shipped v1.7.3's 29-byte ChatOSS.app.tar.gz (an empty gzip from a stale
  target dir, minisign-signed blind): the updater verified the signature, extracted an
  empty tar, and DESTROYED every macOS install that updated. If ANY line below errors or
  prints something unexpected, the artifact is bad — rebuild; do NOT sign, upload, or
  mirror it.
  ```bash
  TARBALL=src-tauri/target/universal-apple-darwin/release/bundle/macos/ChatOSS.app.tar.gz
  # Size check — a real app tarball is tens of MB; a stub is bytes.
  [ "$(wc -c < "$TARBALL" | tr -d ' ')" -gt 5000000 ] && echo "size OK" || { echo "STUB TARBALL — STOP"; exit 1; }
  # Structure check — must list ChatOSS.app/ entries.
  tar -tzf "$TARBALL" | head -3
  # Gatekeeper check — should say "accepted / Notarized Developer ID"
  spctl -a -t open --context context:primary-signature "$DMG"
  # Version check — must match the version being released
  tar xzf "$TARBALL" -O 'ChatOSS.app/Contents/Info.plist' \
    | plutil -p - | grep CFBundleShortVersionString
  ```

  ### Step 8 — Upload Mac assets to the source release (still a draft)
  ```bash
  gh release upload "v$V" "$DMG" \
    src-tauri/target/universal-apple-darwin/release/bundle/macos/ChatOSS.app.tar.gz \
    src-tauri/target/universal-apple-darwin/release/bundle/macos/ChatOSS.app.tar.gz.sig \
    -R pagecow/chat-oss
  ```

  ### Step 8b — Verify the updater signatures FROM THE DRAFT 🔴 BLOCKING — before Step 9
  Steps 5–7 are blind to an artifact signed with the WRONG key — and that failure is silent and total:
  every installed copy downloads the update, fails minisign verification against the public key baked into
  the app, and refuses it (for that platform, for every user). CI signs the Windows/Linux installers with
  the `TAURI_SIGNING_PRIVATE_KEY` **repo secret**, so a mis-pasted or rotated secret is exactly how it
  happens. Download the draft's updater artifacts and check each `.sig` against `tauri.conf.json`'s key:
  ```bash
  D="$(mktemp -d)" && gh release download "v$V" -R pagecow/chat-oss -D "$D" \
    -p 'ChatOSS.app.tar.gz*' -p '*x64-setup.exe*' -p '*.AppImage*'
  node scripts/verify-updater-sig.mjs \
    "$D/ChatOSS.app.tar.gz" "$D/ChatOSS.app.tar.gz.sig" \
    "$D/ChatOSS_${V}_x64-setup.exe" "$D/ChatOSS_${V}_x64-setup.exe.sig" \
    "$D/ChatOSS_${V}_amd64.AppImage" "$D/ChatOSS_${V}_amd64.AppImage.sig"
  # exit 0 + "ALL SIGNATURES VALID" only if EVERY pair verifies. Any FAIL → do NOT publish.
  ```
  `node scripts/verify-updater-sig.mjs --selftest` proves the checker itself (an RFC 8032 known-answer test plus
  negative controls, including "signed by a different key"). First run on v1.38.0 — the first release built by
  the public repo's CI with a re-created signing secret — and it passed on the PUBLIC copies after the mirror too
  (they were checksum-identical to the draft's, so it must; Step 11 is where you prove that).

  ### Step 9 — Publish the source release (makes it non-draft)
  ```bash
  gh release edit "v$V" --draft=false -R pagecow/chat-oss
  ```

  ### Step 10 — 🔴 MIRROR TO THE PUBLIC RELEASE REPO (agents keep missing this!)
  Installed copies of the app poll the separate release-channel repo
  `pagecow/chat-oss-releases` (its `updater.json`), not the source repo. **If this step is skipped, users never see the update.**

  **Option A — try the workflow first** (may fail if GitHub Actions runners are unavailable).
  **Look before you dispatch:** publishing the draft in Step 9 usually fires the mirror by itself
  (v1.38.0: an `event: release` run started 4 s after `gh release edit --draft=false`). A dispatch on top
  of it only queues a redundant second pass.
  ```bash
  gh run list -R pagecow/chat-oss --workflow=publish-releases.yml -L3 --json databaseId,event,status,conclusion
  # A run with event "release" for this tag already exists → just watch it: gh run watch <id> --exit-status
  # No such run after ~30 s → dispatch it yourself:
  gh workflow run publish-releases.yml -R pagecow/chat-oss -f tag="v$V"
  sleep 10 && gh run list -R pagecow/chat-oss --workflow=publish-releases.yml -L1
  # watch the run; if it succeeds, skip to step 11
  ```

  **Option B — 🔴 manual mirror (if the workflow fails OR GitHub Actions runners are unavailable —
  check https://www.githubstatus.com — do NOT wait for GitHub to recover):**
  ```bash
  PUBLIC_REPO="pagecow/chat-oss-releases"
  ASSET_DIR="/tmp/chatoss-release-assets"

  # Download all assets from the source release
  rm -rf "$ASSET_DIR" && mkdir -p "$ASSET_DIR"
  gh release download "v$V" -R pagecow/chat-oss -D "$ASSET_DIR" --clobber

  # 🔴 SIZE SANITY GATE — do not skip. A minisign-SIGNED 29-byte
  # ChatOSS.app.tar.gz (empty gzip, built from a stale target dir and signed
  # blind) shipped in v1.7.3: the updater verified the signature, extracted an
  # empty tar, and DESTROYED every macOS install that updated. Installers are
  # megabytes; only .sig/.json are small.
  for f in "$ASSET_DIR"/*; do
    case "$(basename "$f")" in *.sig|*.json) continue ;; esac
    [ "$(wc -c < "$f" | tr -d ' ')" -lt 1000000 ] && { echo "STUB ARTIFACT: $f — STOP, rebuild it"; exit 1; }
  done

  # Create the public release if it doesn't exist
  if ! gh release view "v$V" -R "$PUBLIC_REPO" >/dev/null 2>&1; then
    gh release create "v$V" -R "$PUBLIC_REPO" --title "ChatOSS v$V" --notes "Release v$V"
  fi

  # Upload ALL assets to the public repo
  gh release upload "v$V" "$ASSET_DIR"/* -R "$PUBLIC_REPO" --clobber

  # Publish latest.json (legacy check)
  LATEST=$(jq -n \
    --arg v "$V" \
    --arg u "https://github.com/$PUBLIC_REPO/releases/latest" \
    --arg n "https://github.com/$PUBLIC_REPO/releases/tag/v$V" \
    --arg p "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '{version:$v, downloadUrl:$u, releaseNotesUrl:$n, publishedAt:$p}')
  SHA=$(gh api "repos/$PUBLIC_REPO/contents/latest.json" --jq '.sha' 2>/dev/null || echo '')
  CONTENT=$(printf '%s' "$LATEST" | base64 | tr -d '\n')
  if [ -n "$SHA" ]; then
    gh api "repos/$PUBLIC_REPO/contents/latest.json" -X PUT -f message="Update latest.json for v$V" -f content="$CONTENT" -f sha="$SHA" >/dev/null
  else
    gh api "repos/$PUBLIC_REPO/contents/latest.json" -X PUT -f message="Update latest.json for v$V" -f content="$CONTENT" >/dev/null
  fi

  # Publish updater.json (Tauri updater manifest — per-platform {signature, url})
  # Build the platforms map from the downloaded .sig files
  PLATFORMS='{}'
  for KEY_FILE in "darwin-aarch64:*.app.tar.gz" "darwin-x86_64:*.app.tar.gz" "windows-x86_64:*-setup.exe" "linux-x86_64:*.AppImage"; do
    KEY="${KEY_FILE%%:*}"; GLOB="${KEY_FILE##*:}"
    FILE=$(cd "$ASSET_DIR" && ls $GLOB 2>/dev/null | head -1)
    [ -z "$FILE" ] && continue
    [ ! -f "$ASSET_DIR/$FILE.sig" ] && continue
    SIG=$(cat "$ASSET_DIR/$FILE.sig")
    PLATFORMS=$(printf '%s' "$PLATFORMS" | jq \
      --arg k "$KEY" --arg s "$SIG" \
      --arg u "https://github.com/$PUBLIC_REPO/releases/download/v$V/$FILE" \
      '. + {($k): {signature:$s, url:$u}}')
  done
  UPDATER=$(jq -n \
    --arg v "$V" --arg notes "Release v$V" \
    --arg date "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --argjson platforms "$PLATFORMS" \
    '{version:$v, notes:$notes, pub_date:$date, platforms:$platforms}')
  SHA=$(gh api "repos/$PUBLIC_REPO/contents/updater.json" --jq '.sha' 2>/dev/null || echo '')
  CONTENT=$(printf '%s' "$UPDATER" | base64 | tr -d '\n')
  if [ -n "$SHA" ]; then
    gh api "repos/$PUBLIC_REPO/contents/updater.json" -X PUT -f message="Update updater.json for v$V" -f content="$CONTENT" -f sha="$SHA" >/dev/null
  else
    gh api "repos/$PUBLIC_REPO/contents/updater.json" -X PUT -f message="Update updater.json for v$V" -f content="$CONTENT" >/dev/null
  fi
  echo "Manual mirror complete."
  ```

  ### Step 11 — VERIFY the release is live (NOT complete until this passes)
  Check the release-channel repo `pagecow/chat-oss-releases` (not the source repo). Use the repo-API read, NOT raw.githubusercontent
  (the raw CDN caches ~5 min and WILL show a stale `updater.json` right after a mirror):
  ```bash
  # All four platform keys must be present in updater.json
  gh api repos/pagecow/chat-oss-releases/contents/updater.json --jq '.content' | base64 -d | jq '{version, platforms: (.platforms | keys)}'
  # latest.json version must match
  gh api repos/pagecow/chat-oss-releases/contents/latest.json --jq '.content' | base64 -d | jq '.version'
  # Public release must have all assets — WITH sane sizes (installers are MB;
  # only .sig/.json are small; a bytes-sized installer is the v1.7.3 stub bug)
  gh release view "v$V" -R pagecow/chat-oss-releases --json assets --jq '.assets[] | "\(.size)\t\(.name)"' | sort -k2
  # 🔴 Fresh-download the darwin tarball FROM THE PUBLIC RELEASE and prove it's a real app
  # (this exact check, skipped, is how the signed 29-byte stub shipped):
  cd "$(mktemp -d)" && gh release download "v$V" -R pagecow/chat-oss-releases -p 'ChatOSS.app.tar.gz'
  [ "$(wc -c < ChatOSS.app.tar.gz | tr -d ' ')" -gt 5000000 ] || { echo "PUBLIC TARBALL IS A STUB"; exit 1; }
  tar -xzf ChatOSS.app.tar.gz && codesign --verify --deep --strict ChatOSS.app \
    && /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' ChatOSS.app/Contents/Info.plist
  ```
  All four platforms must be present: `darwin-aarch64`, `darwin-x86_64`, `windows-x86_64`, `linux-x86_64`.
  If ANY is missing, re-run step 10 (Option B). The release is NOT complete until this verification passes.

  ---

  **Critical warnings (keep in mind throughout):**
  - **Never ship an arch-only Mac build** — universal only, or one Mac architecture can't install/update.
  - **🔴 NEVER hand-create the updater tarball or signature.** If `npm run tauri build` fails partway,
    the `.app.tar.gz` and `.sig` may be STALE from a previous build. Uploading a stale tarball causes an
    **infinite update loop** (the app downloads the "update", but its `Info.plist` still says the old
    version, so it thinks it needs to update again). The fix: delete the stale
    `bundle/macos/ChatOSS.app.tar.gz*`, re-run `npm run tauri build -- --target universal-apple-darwin`
    (it regenerates both the tarball AND the `.sig` atomically), then upload THOSE files.
  - **`npm run tauri build` REQUIRES the updater signing env** — `createUpdaterArtifacts` is always on,
    so export `TAURI_SIGNING_PRIVATE_KEY` + `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` before building.
  - **🔴 The `chatoss` CLI binary can ship STALE from a universal macOS build — always prove the bundled copy is the build you just made.** `npm run tauri build -- --target universal-apple-darwin` compiles every `[[bin]]` for both arches but only lipos the MAIN binary (`chat-oss`) into `target/universal-apple-darwin/release/`. `scripts/lipo-chatoss-universal.sh` exists to lipo + Developer-ID-sign `chatoss` there — and for a long time **nothing invoked it**, so the bundler silently copied whatever `chatoss` was left in that directory from an earlier build. v1.14.2 and the first v1.14.3 build both bundled a CLI binary from a previous day. The per-arch binaries under `target/{aarch64,x86_64}-apple-darwin/release/chatoss` were correct the whole time; only the lipo'd copy was old, so nothing failed and nothing looked wrong. Fixed in v1.14.3 by wiring it into `tauri.conf.json` → `build.beforeBundleCommand` = `node scripts/prebundle.mjs` (node, not bash, because that hook also runs on the Windows/Linux release runners, where it no-ops). Still verify per release — a build hook can regress like anything else:
    ```bash
    B=src-tauri/target/universal-apple-darwin/release/bundle/macos/ChatOSS.app/Contents/MacOS
    stat -f "%Sm  %N" "$B/chatoss"                    # must be from THIS build, not an earlier day
    strings -a "$B/chatoss" | grep -c "<a string you just added>"   # expect 2 (one per arch slice)
    strings -a "$B/chatoss" | grep -c "<the string you replaced>"   # expect 0 — the control
    ```
    The control line is the point: a grep for a string that is present in both the old and new binary proves nothing. Pair every "new string is there" check with "old string is gone".
  - **`cmd | tail` HIDES a failing command from `||`.** `xcrun notarytool submit … | tail -3 || <fallback>` never runs the fallback, because the pipeline's exit status is `tail`'s (0). That shipped an **unnotarized** DMG past a `||` fallback during v1.14.3 (caught only by `spctl` printing `rejected / Unnotarized Developer ID`). Use `set -o pipefail`, check `spctl` after every notarization, and never trust a `||` fallback attached to a pipeline.
  - **A failed `release.yml` Linux job is usually a runner apt flake, not your code — read the log before touching anything.** Seen on v1.14.2: the job died at `apt-get update` with exit code 100 because the **Chrome apt repo preinstalled on the GitHub runner image** was mid-mirror-sync (`Failed to fetch …/chrome-stable/deb/… Packages.gz  File has unexpected size (1404 != 1407)`). Nothing to do with ChatOSS — the fix is to re-run the job, not to change the workflow:
    ```bash
    gh run view <RUN_ID> --json jobs --jq '.jobs[]|{name,status,conclusion}'   # which job failed
    JOBID=$(gh run view <RUN_ID> --json jobs --jq '.jobs[]|select(.conclusion=="failure")|.databaseId')
    gh api "repos/pagecow/chat-oss/actions/jobs/$JOBID/logs" | tail -60        # --log-failed refuses while the run is in progress
    gh run rerun <RUN_ID> --failed                                             # only once the whole run is completed
    ```
    Two gotchas that cost time here: `gh run view --log-failed` returns "logs will be available when it is complete" while a sibling job is still running (use the `actions/jobs/<id>/logs` API instead), and `gh run rerun --failed` likewise needs the run finished. **Do not publish/mirror a release whose Linux job never succeeded** — `updater.json` would ship without `linux-x86_64` and Linux users would silently never see the update.
  - **The `publish-releases.yml` auto-trigger is not guaranteed** — a release published by `tauri-action`
    (GITHUB_TOKEN) suppresses the `release: published` event, but publishing the DRAFT yourself with `gh`
    (a user token) normally fires it (v1.38.0). So check `gh run list` first and dispatch only if no
    `event: release` run appeared, or do the manual mirror (Option B). **GitHub Actions runners can be
    unavailable — do NOT wait, mirror manually.**

---

## 🔍 Debugging & verification rules

Each rule carries the one-line story that earned it, from the two-day OpenCode
terminal freeze (full account: `docs/opencode-terminal-freeze-postmortem.md`;
the step-by-step method: `docs/debugging-runbook.md`).

- **🔴🔴 v1.27.0 BRICKED EVERY INSTALL THAT UPDATED (2026-09-22) — a `useSyncExternalStore` whose
  `getSnapshot` returned a NEW array on every call.** `lib/remix.ts`'s `listRemixes()` was
  `[...load()].sort(…)`, passed straight in as getSnapshot. React compares snapshots with `Object.is`,
  so every read looked like a change: render → commit → consistency check → forced re-render → … →
  error **#185** ("Maximum update depth exceeded"). It ran in `useRemixWorkspace` at the APP ROOT, so
  every user got "ChatOSS hit a rendering error" on every start — Reload and Reset view could not escape
  it, and the dock's Update button never rendered, so affected users needed a manual reinstall. Rules:
  (1) **a getSnapshot must return the SAME reference until the store changes** — cache the derived
  value and clear it in every writer (never sort/map/filter inside getSnapshot); pin it with a
  `listX() === listX()` test (`remix.test.ts`). (2) **Every release gate must render the real app**:
  `--self-test` renders `SelfTestApp` and prod-parity drove only a harness page, so nothing ever
  mounted `App` — prod-parity now loads the built `index.html` and fails on the crash screen (it fails
  on the v1.27.0 bundle). (3) The crash screen shows the error MESSAGE (WKWebView's `error.stack` has
  none — the report arrived as bare minified frame names) and offers **Update ChatOSS**, so a future
  root crash can update itself. Diagnosis method that worked: rebuild the release commit WITH the main
  tree's `.env.local` until the asset hash matches the report (`main-BSva9smz.js`), then read the
  bundle at the reported line:col — the frames decoded to React's `forceStoreRerender` in minutes.
- **🔴 Symptom-verified ≠ component-verified — a fix is only VERIFIED when the primary repro passes in the environment it failed in.** A green dev harness plus a green unit suite proves nothing about prod-only bug classes: four releases of the terminal freeze shipped "verified" (each verified a different component) while the user's repro was still red in the packaged app. Name the environment you verified in, every time.
- **🔴 On any packaged-app bug, establish which build the user runs (packaged vs `tauri dev` vs `vite preview`) FIRST, and run the prod-vs-dev bisect BEFORE theorizing.** Dev serves unminified, unlowered ESM — the freeze was a bundler defect, so every dev-side theory and verification was structurally incapable of seeing it. Dev green + packaged red ⇒ build-only class ⇒ instrument the built artifact, not the source (`docs/prod-parity-harness.md`, `scripts/check-bundle.mjs`).
- **🔴 Arm `window.onerror` + `unhandledrejection` capture BEFORE theorizing about a silent/hung/frozen failure.** The freeze had no visible error anywhere — the thrown `ReferenceError` was one line away the whole time and was named in a single probe run once errors were armed inside a production build. xterm swallows write callbacks that never fire; the app must surface what it throws.
- **🔴 Any self-repair/watchdog requires proof of quiescence on healthy systems (the frame-liveness pattern) + a kill switch.** The v1.15.0 paint watchdog judged terminals that COULD not paint (macOS suspends rAF for non-frontmost windows while `document.hidden` stays false) and rebuilt healthy backgrounded terminals in a loop — **the repair was the bug** until `makeFrameLiveness()` (v1.15.2) required proof an animation frame actually ran before judging. Destructive repair needs a positive liveness proof and an off switch.
- **🔴 Surface with reasons, never silently repair.** Verdicts ("terminal X rebuilt because painted=0 for 30s", "agent Y blocked at trust dialog, kept alive, handed to you") — not invisible action. Silent repairs hide the very evidence the next debugging step needs.
- **🔴 Never guess destructive-adjacent answers — positive identification or surface to the user.** The trust-gate's `?? 0` fallback literally pressed "No, exit" and quit Claude Code on every spawn (fixed v1.15.1: cursor-selected detection + never-guess). A default that picks an option on the user's behalf is not a fallback, it is an unattended decision.
- **🔴 Diagnostics probes must never touch user conversations.** The `useChat` reaper disposes terminal agents whose `conversationId` is not a real conversation — ad hoc probes were killed in <1s, and anything that borrows a real conversation id can corrupt it. Probes get exempt/diagnostics ids, never user ones.
- **🔴 Never run `ps eww`-style env dumps — they leak secrets into transcripts.** The hunt's session transcript (a 10 MB JSONL) ended up containing the Apple notarization password from two `ps` env dumps; it had to be quarantined and re-rendered redacted. Inspect process env through a redacting lens or not at all.
- **Differential testing: when the user names something that WORKS, treat it as a control and diff against it EARLY.** "term-coder works" sat unused for two days while four releases aimed at the wrong layer — running the same input through the working and the broken surface and diffing the difference is the cheapest decisive probe on offer.
- **Bug-report triage: the FIRST response to any bug report elicits the decisive clues instead of starting to theorize** — exact visible state (screenshot/verbatim), other affected surfaces, a known-working reference, build + launch mode, versions. The freeze was debugged backwards for two days because those five answers arrived one at a time. (Full protocol: `docs/debugging-runbook.md` Step 0.)
- **Multi-session hunt? Keep a live ledger.** Copy `docs/debug-ledger-template.md` to `tmp/debug/LEDGER.md` at the START of the hunt and update it after every probe (repro + 🟢/🔴, hypotheses table with disproven rows KEPT, environment, timeline, next steps). Four models rotated through the freeze; continuity depended on hand-written briefs. Record lessons as you go — update this file as part of finishing the task, not as a postmortem.
- **🔴 A lint guard's coverage set must be DERIVED from its source of truth, never hand-listed — a hand list drifts within a day.** `scripts/check-unraced-invokes.mjs`'s bridge-fn allowlist fell out of sync with `lib/pty.ts` the same day four new exports shipped, and two turn-path awaits went out unraced (`diagnose_terminal`'s `terminalSessionStats`, `run_command`'s `agentExecBackground`). Fixed by deriving the covered set from `lib/pty.ts` + `terminalApi.ts`'s own value exports at scan time (import aliases resolved per file), scanning every `await` on a line and inside `Promise.all`/`allSettled`/`any`, following an await whose operand starts on the next line, and rejecting an exemption marker that carries no reason (`// unraced-invoke: exempt — <reason>`). Settings → Diagnostics' awaits are raced independently (10s) and fetch the error log without going through the terminal bridge at all.

---

## Architecture map

```
src/
  App.tsx                 App shell, theme, Chat-mode state, Ollama wiring, image attach, section switching.
                          Also OWNS both chat engines (the Kanban store + useKanbanChat) so background runs
                          survive a section switch. Per-conversation run registry + ask_question loop for Chat.
  main.tsx                React entry
  components/
    ChatPanel.tsx         Chat-mode transcript + Composer (image attach: drag/paste/button, edit-and-resend)
    ModelSelector.tsx     Model picker: installed locals + SAVED cloud models (from the Models app) INTERMIXED,
                          pull/delete, capability badges, A–Z/Recent sort + Cloud show/hide filter. Signed-in shows a
                          "Browse & save in the Models app" row (onOpenModelsApp), NOT a live catalog. A user who can't
                          run cloud models (signed out / free) gets the greyed-out "Cloud models" group +
                          "Create account" / "Choose a plan" push instead (see "First run / onboarding" below).
    OllamaSetup.tsx       First-run screen — OLLAMA-ONLY: install → open → auto-continue / start / can't reach
                          (see "First run / onboarding" below)
    RecommendedModelDownload.tsx  One-click download of RECOMMENDED_LOCAL_MODEL on the Chat + Code no-models screens
    SettingsModal.tsx     Windowed-MODAL settings page (two-column: left nav + scrolling panel), cloud account in the nav, then
                          system prompt, Ollama URL, default effort level, theme, command allowlist
    AppDock.tsx           The bottom dock (see "The app shell + bottom dock" below): section
                          switcher (left) + Sign in / Settings (right) + Update nudge
    ConfirmDialog.tsx, ConversationMenu.tsx, CodeEditor.tsx, FileTree.tsx, SectionSwitcher.tsx
    ConversationStatusDot.tsx  Sidebar status dot: running (bouncing dots) / awaiting (amber) / done (green) / idle
  kanban/
    KanbanSection.tsx     3-column shell: [library | chat pane | board] + resize handle + window-controls
    KanbanLibrarySidebar.tsx  Projects + nested chats (drag a chat between projects)
    KanbanChatPane.tsx    Middle column: the agent chat (transcript + PaneComposer). Has image attach + a top window-drag strip
    KanbanBoard.tsx       The board (columns row). Renders CardEditor for add/edit
    KanbanColumn.tsx, KanbanCard.tsx, KanbanRowMenu.tsx
    CardEditor.tsx        The "Edit task"/"New task" modal (Title + Description today)
    useKanbanStore.ts     Board DATA MODEL + all mutations + serializeBoard() + SQLite persistence (useDbPersist)
    useKanbanChat.ts      The AGENT ENGINE: streamAssistantReply() tool loop, runTurn(), buildSystemContent(), prompts
    types.ts              KanbanBoard / KanbanColumn / KanbanCard / KanbanConversation
                          + labels (KanbanLabel/Option, board-level), subtasks (KanbanSubtask) & comments (KanbanComment), per-card
    storage.ts            Kanban content loads (SQLite preload cache on desktop, localStorage in the browser
                          preview) + the activeBoard localStorage key. Saves go through lib/useDbPersist.
  models/
    ModelsSection.tsx     The Models section shell — THREE columns like Kanban: [ "Your models" sidebar (the
                          picker: locals + saved cloud + API-key rows, selector-popup style, click = use, hover
                          × = un-save cloud / uninstall local) | ModelsChatPane (the "Model scout" agent,
                          resizable/collapsible) | main column, which is itself TWO panes: a content filters
                          sidebar (Best-at-code by usage level, Discover, Source, Openness, Capabilities,
                          Context — the filters moved OUT of the top toolbar into this left rail) + the
                          results/detail pane (slim search+sort toolbar, then Popular top-10 + Newest top-10 +
                          the filterable/sortable catalog, OR a single-model detail screen when a card body is
                          clicked) ]. Ollama.com-style rows: description, colored capability chips, usage-draw
                          meter (NEVER a $ amount), reported benchmark chips. Cards do copy-id, Save/Remove
                          (cloud), Use, Uninstall (local, frees disk); local discovery is a "Browse ollama.com ↗"
                          link + type-any-name Pull. Fetches the public browse catalog itself (seeded from the
                          gated catalog) + the public enrichment index via lib/modelMeta.ts. See "The Models
                          section" below.
    ModelsChatPane.tsx    The Model-scout chat UI: transcript + composer (globe/reasoning/model picker), chat
                          HISTORY popover + New chat in the titlebar (no library sidebar), token gauge +
                          ContextPopover ('picker' category). Deliberately trimmed vs the other panes: no image
                          attach, no "@" mentions, no plan checklist — add them here too if a rule-7 port needs.
    useModelsChat.ts      The Models AGENT ENGINE: near-clone of useKanbanChat (same tool loop, retries,
                          replayTurns honesty, ask_question, empty-reply guard) with the
                          PICKER as the per-turn context, lib/modelsTools.ts as the toolset, and its own
                          SQLite domain (models_chats). Self-loads the browse catalog + enrichment index.
  connect/
    ConnectSection.tsx    The Connect app shell — three columns like Kanban/Models: [ "Your servers" sidebar
                          (connections + live status dots) | ConnectChatPane (the Connect assistant) | main:
                          connected-server cards (enable toggle / Test / Reconnect / Remove) + the featured
                          connector grid (GitHub, Stripe, Vercel, Supabase, Resend, Gmail, Expo) + custom-server form ].
                          Credentials are pasted in ITS sheet (ConnectSheet) — never through chat.
    ConnectChatPane.tsx   The Connect chat UI (ModelsChatPane clone; .connect-chat-* classes in connect.css)
    useConnectChat.ts     The Connect AGENT ENGINE: Models-engine clone with an ASYNC executor
                          (lib/connectTools.ts) + the live MCP tools in its own toolset; SQLite domain
                          connect_chats. See "The Connect app + MCP runtime".
  auto/
    types.ts              🔴 ALL that remains of the DELETED Auto app: the pure schedule-TRIGGER
                          primitives (AutoTrigger + describeTrigger/computeNextRunAt/
                          scheduleOccurrenceKey/triggerIntervalMs). Kept because the `background`
                          capability's scheduler reuses them — see "The Auto app (DELETED)".
    scheduleDedupe.test.ts  Locks scheduleOccurrenceKey's cross-window dedupe (the "daily task ran 4×" bug).
  apps/
    AppsSection.tsx       The Apps app — the OS app manager + the App Store, a LEFT-side dock app with a
                          colorful tile (owner decision 2026-07-20). Two top-left tabs (the last choice
                          persists; Store defaults open): STORE = browse published apps (category +
                          popularity/new filters) + the publish wizard (name/description/category/GitHub
                          repo link, reviewed instantly by DeepSeek V4.1 Flash, charged to the account;
                          the store hosts no .aip files — cards open the repo in the DEFAULT browser).
                          The detail view of a listing YOU published carries a publisher-only Delete:
                          cloud rows go through RLS `store_apps_author_delete` (author_id = auth.uid();
                          storeCloud.deleteStoreApp + appStoreData.removeStoreApp — cloud row first, then
                          the local record; refusals leave the listing live and say why), and a local
                          never-published submission deletes from app-store.json;
                          LIBRARY = the installed-apps manager: Mac-style apps grid; click opens; ⋯ button
                          AND right-click both open the manage menu (owner ask 2026-07-20:
                          right-click-to-delete lives HERE, never on the dock): Open / Export .aip /
                          Permissions / Show-in-dock toggle (external apps too, not just built-ins) /
                          Remove-with-confirm. Building apps lives in the CODE app's Create mode — the
                          "Create an app" button navigates there (CODE_CREATE_MODE_KEY). Built-ins are
                          permanent (hideable, never removed). The publish wizard component is the SHARED
                          src/apps/StorePublishDialog.tsx — Code > Create's "Publish to Store" button
                          opens the same dialog.
    (Create view:       CreateSection.tsx is GONE — the view lives in src/code/CodeSection.tsx as a MODE
      src/code/         of the Code app now (Code|Create toggle; Apps' "Create an app" button navigates
      CodeSection.tsx)  there). REUSES THE CODE ENGINE (useChat with isCreate:true, create_chats domain) —
                          2 columns [ CodeChatPane | live preview ]. The LEFT sidebar is the FULL CodeSidebar
                          (projects + nested conversations + live agent status + parallel runs + ＋-new-chat).
                          The chat column is user-resizable (drag handle, double-click resets). Create-only
                          tool `preview_check` boots the .aip off-screen (lib/previewProbe) so the agent SEES
                          blank frames / console errors / blocked embeds; the end-of-turn `verify` is .aip-aware
                          (manifest + entry validation, NOT tsc — tsc only runs when a tsconfig.json exists).
                          The toolbar carries Publish → packageAndInstallApp (which records the folder's git
                          `origin` as the app's source repo when it is a github.com repo — update checks + the
                          titlebar Check-for-updates, exactly like a Store install) and Publish to Store → the
                          shared StorePublishDialog. 🔴 THERE IS NO SEPARATE CREATE ENGINE — Create IS the Code
                          agent with one flag. Any fix to the Code engine applies to Create automatically; never
                          fork the loop. (The legacy standalone implementation — CreateChatPane.tsx,
                          useCreateChat.ts, useCreateStore.ts, CreateProjectSelector.tsx, lib/createTools.ts —
                          was orphaned in 0.6.3 and DELETED in 0.9.6; don't resurrect it.)
    CreatePreview.tsx     The live preview pane — mounts the app being built in the same sandboxed runtime a
                          docked .aip uses; re-launches on file mutation. Fullscreen overlay.
    apps.css
  docs/
    DocsSection.tsx       The Docs app: grouped sidebar (Start Here / Example Apps / window.chatoss API /
                          Shipping / More) + article. API pages are verified against lib/appBridge.ts —
                          document ONLY what works, each with a complete copy-paste example. Topic changes
                          scroll the article to the top; EVERY page has a sticky "Copy page" button
                          (markdown for AI conversations).
    exampleApp.ts         THREE worked examples (Notepad = basics, To-Do = AI tools, Chatbot = streaming
                          multi-turn chat), each 5 files as strings + per-file explanations + its own icon.
                          SINGLE SOURCE for the docs' clickable file trees AND the Install/Download buttons
                          (the real zip→parse→install pipeline) AND exampleMarkdown() (Copy page for
                          example topics) — docs and artifacts cannot drift.
    aiGuide.ts            AI_BUILD_GUIDE — the "Build with AI" page's copyable markdown contract that
                          teaches ANY AI agent the .aip format + full window.chatoss API. 🔴 Keep in
                          lockstep with lib/appBridge.ts/appManifest.ts/platformApi.ts/aip.ts — the CODE
                          is the source of truth, this prose is not. One of THE FOUR DOC SURFACES.
    docsIndex.ts          The search_docs CORPUS (DOCS_PAGES: the guide + a capability matrix generated
                          from lib/capabilities.ts) + AIP_GUIDE_SUMMARY (the condensed capability list in
                          the Create agent's system prompt) + CAPABILITY_API (Record<AppCapability,string>,
                          so tsc forces an entry per capability). One of THE FOUR DOC SURFACES.
    docsTruth.test.ts     🔴 THE ANTI-DRIFT TEST for all four doc surfaces: every documented
                          window.chatoss method exists on the REAL bridge, every capability name is in
                          the AppCapability union, every tool promised to the Create agent is in a real
                          toolset, and no surface mentions the deleted Auto app. See its own bullet under
                          ".aip apps".
    capabilitiesMatrix.test.ts  Locks the matrix page's data flow: the corpus's capability page is
                          generated from the LIVE capabilities.ts registry, and search_docs finds it.
    pageMarkdown.ts       articleToMarkdown(): rendered-DOM → markdown converter behind "Copy page"
                          (headings, lists, tables, code fences, cards, method rows, flow diagrams).
    docs.css
  components/AppRuntimeView.tsx  Renders a RUNNING .aip app: titlebar (icon + name + close) + the sandboxed
                          iframe via lib/appRuntime.launchApp; file-drop overlay (fileDrop capability).
  lib/appRegistry.ts      The OS's installed-apps table: APP_DESCRIPTORS (built-ins, + dataFiles ownership)
                          AND external entries ({module: appId, origin:'external', name, icon}), dockVisible
                          state, useInstalledApps() subscription
  lib/platformApi.ts      🔴 THE machine-readable PLATFORM API REGISTRY — one structured description of
                          every window.chatoss namespace + method (signature, capability, headless /
                          prompts / mutating). Held against the real buildAppBridge() in BOTH directions
                          by lib/platformApi.test.ts, and returned verbatim by platform.apis(). Prefer it
                          over any prose surface when they disagree.
  lib/appTheme.css        Design TOKENS injected into every .aip frame (light-first; the host STAMPS
                          data-theme on the app document root — apps must never use prefers-color-scheme).
  lib/appUi.css           The platform COMPONENT stylesheet injected after the tokens: the built-in
                          sections' visual language as semantic classes (.app-shell/.btn/.list-row/
                          .modal/…) so a plain-HTML app looks like the OS. See "The .aip STYLE CONTRACT".
  lib/aip.ts              The .aip FORMAT: a .aip IS a zip (fflate) — parseAipBytes (junk/root-strip,
                          manifest validation, icon→data URL, 20MB cap, builtIn forced false),
                          buildAipBytes, base64 helpers
  lib/externalApps.ts     The installed-.aip STORE: records (manifest + files b64 + icon) in SQLite domain
                          external_apps, install/uninstall/update-in-place (+ manifestAdditions capability
                          diff → app-update approval), appFolderFor() → the runtime's AppFolder.
                          Self-initializes at import; syncs light entries into appRegistry. Also records
                          sourceRepoUrl + installSnapshot (update tracking) — set by Store installs AND by
                          local publishes whose folder has a github.com git origin (lib/appPackage.ts
                          detectPublishSource); preserved across in-place updates that pass no source.
  lib/aipUpdateCheck.ts   GitHub update checker for tracked apps (sourceRepoUrl): the repo's latest
                          release tag is PRIMARY (api.github.com — not CDN-cached), the cache-busted repo
                          app.json the FALLBACK; version-based (only strictly-newer offers an update).
                          Drives the Library's Updates section + the app window's Check-for-updates; asset
                          downloads go through Rust (browser fetch is CORS-blocked). Pure half (parsing/
                          version/githubUrlFromRemote) is unit-tested in aipUpdateCheck.test.ts.
  lib/appPackage.ts       packageAndInstallApp — the publish pipeline (folder → .aip zip → the REAL
                          install pipeline), used by Code/Create's Publish button AND the agent's
                          publish_app tool; detectPublishSource records the folder's git origin as the
                          app's source repo (best-effort, never fails a publish).
  lib/appBridgeProxy.js   THE window.chatoss proxy that runs inside every app frame — single source, two
                          consumers (Rust include_str! for aip:// HTML; appRuntime ?raw for srcdoc preview).
                          Sessionless postMessage protocol; keep ES5-ish, dependency-free, no "</script".
  lib/mcp.ts              MCP protocol client (initialize/tools-list/tools-call over the Rust bridge) +
                          connection persistence (mcp-connections.json in App Support)
  lib/mcpRuntime.ts       The OS-level MCP runtime singleton: live sessions, mcpToolDefinitions()
                          (mcp_<slug>_<tool>), executeMcpToolCall(), useMcpServers()/useMcpTools()
  lib/connectTools.ts     The Connect agent's tools (list/enable/disable/reconnect/test/remove/add-custom)
  lib/connectCatalog.ts   The featured one-click connector catalog (endpoints + credential hints)
  lib/kanbanColors.ts     Curated label swatch palette + color-name→hex resolver + readableTextOn() contrast
  lib/
    ollama.ts             Ollama HTTP client: streamChat() (NDJSON), tool defs/calls types, getModelContextLength(),
                          StreamInterruptedError, isMlxModel(). Also the Ollama-account/cloud surface:
                          fetchOllamaUser() (/api/me), fetchCloudModels() (/api/experimental/model-recommendations),
                          webSearch()/webFetch() (/api/experimental/web_search|web_fetch) — see "Ollama cloud" below
    webTools.ts           web_search/web_fetch tool defs + executeWebTool() (clips results to bound context use)
    modelRecents.ts       Recently-used model list (localStorage) backing the picker's "Recent" sort
    savedModels.ts        The user's SAVED models (localStorage chatoss.savedModels.v1): load/save/unsave +
                          savedCloudModels() (→ CloudModel[] for the picker). The picker's cloud shortlist.
    modelMeta.ts          Models-app discovery data: usageDrawFromPricing() (the 5-level usage meter — the app's
                          ONLY cost signal, never $), curated POPULAR_MODEL_IDS + MODEL_BENCHMARKS (SWE-bench
                          Verified / Terminal-Bench 2.1), fetchModelMeta() public enrichment (descriptions +
                          created dates, module-cached). See "The Models app redesign" section.
    modelsTools.ts        The Models AGENT's tools: search_models / get_model / list_picker (reads over the
                          catalog + enrichment + picker) and save_model / remove_model / use_model (picker CRUD
                          + active-model switch). Kanban-tools conventions: name-addressed resolution with
                          helpful miss/ambiguity errors, a local snapshot mirroring every mutation, "Error:"
                          prefixes. Plus makesPickerClaims()/buildPickerVerifyPrompt() for self-verification.
    cloud.ts              …also fetchBrowsableCloudModels() (public /api/models?browse=1, no auth) for the Models app
    kanbanTools.ts        The agent's TOOLS: kanbanToolDefinitions + createKanbanToolExecutor()
    askQuestion.ts        Shared ask_question tool (ASK_QUESTION_TOOL + hint) for clarifying questions — both sections
    updatePlan.ts         Code agent's update_plan tool (self-reported live progress checklist) + parser
    outputGuard.ts        Runaway-output guard (guardRunawayOutput): phrase-loop + context-salience (prior-answer
                          restatement) detectors that abort a repetitious cloud stream and trip a corrective retry
    context.ts            Token estimation (incl. tool_calls + tool-schema pricing), fitToContext(),
                          contextWindow(), requestBudget() — see "The context architecture" section
    modelContext.ts       resolveModelContextLength(): the CLOUD-AWARE context-window resolver every
                          engine's gauge + fitToContext MUST use — cloud (OpenRouter) models get their
                          window from the cloud catalog, NOT Ollama /api/show (see the gotcha below)
    compaction.ts         Conversation compaction: background AI summary of older history
                          (ConversationCompaction, resolveCompaction, pickCompactionTarget)
    images.ts             fileToAttachment() (downscale→JPEG), dataUrlToBase64(), isImageFile()
    files.ts              Text-file context attach (@-mention "add a file")
    mentions.ts           @-mention boards/files into chat context
    useStickToBottom.ts   Shared "stick to the bottom while streaming, release the instant the
                          user scrolls up" hook — used by ChatPanel/KanbanChatPane/CodeChatPane's
                          transcript AND (separately) each pane's Thinking/PaneThinking body. See Gotchas.
                          Takes a `resetKey` (the conversation id): a different conversation always opens at its END.
    tailPreview.ts        🔴 The display-only TAIL of a conversation (the newest few messages, read by db_get_tail):
                          parseTailSnapshot (strict — half a tail is rejected whole) + the first-paint budgets. Lives
                          BESIDE `conversation.messages`, never in it. See "Opening a long chat".
    transcriptWindow.ts   The pure arithmetic of the transcript RENDERING WINDOW (how many turns/messages mount first,
                          how big a "show earlier" step is, where the window sits after a regroup, the scroll-anchor
                          math). No React, no DOM — transcriptWindow.test.ts.
    useTranscriptWindow.ts  The React half: mounts the tail, mounts earlier units as the user nears the top, and
                          keeps their place (manual scroll anchoring — WebKit has none). Rendering only: it sees
                          units, never the conversation. Used by ChatPanel / CodeChatPane / KanbanChatPane.
    db.ts                 THE content persistence layer (SQLite via src-tauri/src/db.rs): initContentStore()
                          (one-time JSON→SQLite migration + preload cache), dirty-diff domain savers
                          (saveDomain/flushDbWrites), loadFullItem (lazy loading). See Gotchas → Persistence.
    useDbPersist.ts       The hook every content store persists through (identity-diff → per-row upserts;
                          ~1/sec throttle while streaming, immediate otherwise; localStorage fallback in browser)
    exportBundle.ts       File-menu Export/Import bundle: buildExportBundle / parseExportBundle /
                          summarizeBundle / applyImportBundle (additive merge by id; reads/writes SQLite)
    desktop.ts            Tauri bridge wrappers (read/write/list files, db_* content store, export/import_data, git, exec, Ollama probes)
  ── OS layer: global stores, APIs, approval, app runtime (see docs/architecture.md) ──
    appManifest.ts        The .aip v2 manifest TYPES (AppManifest): id, builtIn, dataStoreRequests,
                          toolsStoreRequests, capabilities, scopedDataKeys — shared by the runtime,
                          approval UI, and Create. Replaces/extends AppDescriptor.
    globalDataStore.ts    The Global Data Store: shared public state (get/set/requestSet), SQLite domain
                          global_data, useGlobalData(). Built-in apps set directly; external apps prompt.
    globalToolsStore.ts   The Global Tools Store: shared tool defs for EVERY chat call (registerTool/
                          requestRegisterTool/unregisterTool/getGlobalTools), SQLite domain global_tools,
                          useGlobalTools(). MCP tools flow through here now (Connect contributes them).
    chatApi.ts            The Global AI Chat API: chatApi.runTurn({messages,tools?,onToken,...}) — wraps
                          streamChat + the tool loop, advertises global tools automatically. window.chatoss.chat.
    terminalApi.ts        The Global Terminal API: requestSession/exec over the PTY bridge, approval-gated
                          (capability 'terminal'). window.chatoss.terminal. Terminal = full machine access.
    fileApi.ts            The Global File API: openDialog/saveDialog/readFile/writeFile/pickFolder via
                          Tauri dialogs + filesystem, approval-gated (capability 'fileAccess'). window.chatoss.files.
    scopedDataStore.ts    App-scoped private data (never in Global Data Store): scopedGet/scopedSet/scopedDelete,
                          SQLite domain scoped_data, namespaced appId::key. Enforced isolation per app.
    approvals.ts          The approval prompt system: requestApproval() → grant decision. SQLite domain
                          app_grants (always/session/denied). Built-ins short-circuit to 'always'; externals prompt.
    appRuntime.ts         The .aip app runtime/loader: unpacks the app folder, mounts index.html in a sandboxed
                          iframe, injects window.chatoss.* scoped to the manifest+grants, lifecycle (launch/focus/close).
    appBridge.ts          Builds the window.chatoss.* object injected into each app's sandbox — routes every
                          call to the lib module + enforces the approval rule. The seam between app code and the OS.
src-tauri/                Rust/Tauri shell. tauri.conf.json holds window config. db.rs = the SQLite content store.
                          aip.rs = the aip:// URI-scheme handler (serves installed app files + injects the bridge)
docs/architecture.md      The OS architecture spec — the single source of truth for the global stores, APIs,
                          approval model, .aip v2 format, sandbox boundary, and window.chatoss.* bridge.
docs/drive-design.md      🔴 The Drive design (approved 2026-08-21, backup shipped 2026-08-24): why ChatOSS-managed storage is
                          a SEPARATE namespace from `files`, the on-disk layout, the drive_files index that
                          is the cloud-backup hook, the drive/driveShared capability split, and §6's record
                          of why reusing `files` with a fixed root was rejected.
docs/kanban-plan.md       Original Kanban build spec
```

State model: **CONTENT** (Chat conversations + folders, Kanban boards + project folders, Kanban chats, Code chats) lives in a **SQLite database** — `~/Library/Application Support/com.chatoss.desktop/chatoss.db` — loaded **lazily** (sidebar metadata at startup; a conversation's messages on open) and written **incrementally** (per-row upserts of only the changed conversation). Small **settings/UI state** stays in `localStorage`. See "Persistence" under Gotchas for the full model, the lazy-stub invariants, and the one-time migration.

### The app shell + bottom dock (`AppDock.tsx`, `.app-root`/`.app-shell`/`.app-dock`)
The window is a vertical stack: `.app-root` (flex column, `100vh`) → `.app-shell` (`flex:1`, the section content) on top, `.app-dock` (a full-width **bottom taskbar**) below. Because the dock is the last flex row, opening it **shrinks the content above** rather than overlaying it — so the section shells fill their parent (`.kanban-shell`/`.code-shell` are `height:100%`, NOT `100vh`; don't regress that or they'll overflow behind the dock).
- **🔴 The section grids need an explicit row track — don't regress this.** `.app-shell` is a grid with only `grid-template-columns`, so its single implicit row is `grid-auto-rows:auto` and grows to its content's *max-content* height. In Chat that's fine (`.chat-workspace` supplies its own `grid-template-rows:40px minmax(0,1fr) auto`), but Kanban/Code put a plain flex-column pane in that row, so the row grew to the **whole transcript's height** — the shell overflowed and the composer slid **under the dock with no scroll** (regression introduced when the shells went `100vh`→`100%`, since `height:100%` couldn't resolve against a content-sized row). Fix: `grid-template-rows: minmax(0, 1fr)` on the section-scoped `.app-shell.app-shell--kanban`/`--code` (bounds the row to the shell's definite height) **plus** on `.kanban-shell`/`.code-shell` (hardens the inner grid for the board/right-drawer/terminal-fit). Adding it to the inner shell *alone* does NOT work — the unconstrained row is on `.app-shell`. Verify in WKWebView: it's stricter than Blink about `%`/`auto` grid-row height.
- **The dock is ALWAYS shown** (`dockOpen = true` in `App.tsx`) — it no longer rides with the left sidebar, so the apps stay reachable when the sidebar is collapsed. It's the last flex row, so it always reserves its height at the bottom. (The old per-section sidebar-open tracking + `onSidebarOpenChange` wiring is gone; `onSidebarOpenChange` is now an **optional, unused** prop on Kanban/Code/Models sections — don't re-wire it to gate the dock.) `AppDock`'s `--closed`/collapse CSS is dead but harmless.
- **🔴 Chat centers its chat on the SCREEN with a FLOATING left sidebar; CODE DOES NOT — its sidebar is in flow — don't regress either.** In Chat (`.app-shell--chat`, a single-column grid) the left sidebar is `position:absolute` (floats over the workspace's left ~300px) and its grid track collapses to 0, so the chat pane spans the full width and its already-centered content (`width:min(100%,760px);margin:0 auto`) sits at the **true viewport center** whether the sidebar is open or collapsed. **The floating sidebar must look EXACTLY like the old in-flow one: flat, same `--bg-sidebar` background, NO border line and NO box-shadow** (a shadow was tried 2026-07-14 and rejected — "looks terrible"); on windows narrower than **1360px** a `@media (max-width: 1360px)` rule gives it a right-edge shadow + `border-radius: 0 14px 14px 0` so the chat visibly tucks under a floating card. **Code is deliberately different (owner, 2026-10): the sidebar is an IN-FLOW grid column and may never cover the chat.** It keeps the chat centered over the dock by mirroring its width in an empty BALANCE column on the right while the drawer is closed — see the Code section's layout bullet. Kanban is unchanged (library stays in-flow with its own separators). **Never add `align-items:center` to `.chat-workspace`** — it un-stretches `.messages-scroll` so it sizes to content and the transcript can't scroll (the welcome/empty state is already vertically centered via `.welcome{height:100%}`).
- **🔴 `.code-chat-pane` and `.code-rightpanel` are pinned with explicit `grid-column: 2` / `grid-column: 3` — don't remove.** A `position:absolute` child leaves grid FLOW, so when the floating sidebar went absolute, auto-placement shifted every later in-flow child one track left: the chat pane landed in the 0px sidebar track (width 0) and the **work area landed in the 1fr chat track — full-window Editor/Diff with the sidebar floating over its tabs** (the 2026-07-14 "Code looks terrible" bug). The only in-flow children of `.code-shell` are the sidebar, the chat pane and the right panel (window-controls, corner cluster, task chips, and `.code-pane-resize` are all absolute), so they carry explicit tracks (`1`, `2`, `3`); the fullscreen override (`.code-shell--fullscreen .code-rightpanel { grid-column: 1 / -1 }`) still wins by specificity. Keeping fixed tracks (0-width when unused) rather than switching to a smaller grid also preserves the drawer's 180ms `grid-template-columns` slide animation (track-count changes can't interpolate).
- **What moved into the dock (Windows-desktop flavor):** the **section switcher** sits at the dock's LEFT — the left-side built-ins (Code|Kanban|Chat|Drive|Models|**Apps**, draggable order in `chatoss.sectionOrder.v1`, now a `string[]` that includes installed app ids) PLUS every installed .aip app's icon pill. **Left-side built-ins render as filled app-TILE icons** (the `Tile` component in SectionSwitcher.tsx: full-bleed 64-unit rounded rect, per-app vertical gradient, white glyph — Code blue, Kanban green, Chat sky, Drive cyan, Models violet, Apps indigo), the same visual species as installed apps' manifest icons; **right-side utilities and Settings stay monochrome outlines deliberately** ("apps are colorful, chrome is quiet" — owner-approved 2026-07-16; the old `sectionColor()` plumbing is gone, tiles self-color). **Apps moved to the left side as a colorful tile 2026-07-20** (owner decision — it's a real app now, not chrome). The RIGHT side (utility, icon-only + hover tooltip, pinned), **in the FIXED order Connect, Docs** (a `UTILITY_ORDER` sort in AppDock — descriptor order is NOT the display order), then the **Settings gear**, then **Sign in** (only when `isCloudConfigured()` AND signed out) LAST. **🔴 Label on the ACTIVE app only (owner decision, 2026-07-16):** inactive pills are icon-only with a `data-tooltip` hover name; the active pill animates open (`.section-switcher-label` max-width/opacity/margin transition — the pill uses `gap: 0` so the collapsed label leaves it centered). **Responsive compact mode:** `AppDock` measures the dock width (hysteresis via a cached full-width, ResizeObserver + window resize) and flips `.app-dock-surface--compact` when it would overflow — which now just hides the active label too (tooltips cover every pill; the tooltip's `::after` is guarded `:not(.drop-after):not(.is-dragging)` because the drag-insertion marker shares `::after`). **🔴 `.app-dock-left` must stay `flex: 0 0 auto`** — flex-shrinking clusters compress into visual overlap AND defeat the overflow measurement (scrollWidth never grows), which is exactly the bug that shipped when it was `min-width: 0`. The native Apps menu deliberately keeps the stable default order. `SectionSwitcher` uses **individual pills** — `AppDock` is its only consumer. Internal HTML5 drag targets cancel BOTH `dragenter` and `dragover` for WKWebView, just like file drops. The dock is a centered, shrink-to-fit **pill** (`.app-dock-surface`) with rounded top corners and a **1px hairline border** (top/left/right, no bottom).
- **Update nudge (real self-update):** when `useUpdateCheck` reports `available`, an **Update button slides in to the LEFT of the switcher**, shoving it right (`.app-dock-apps--nudged`). Clicking it runs the Tauri updater in place: the button turns into a live **progress ring / percentage** (`downloading` → `installing` → `ready`), then `relaunch()`s into the new version — no browser, no manual install (see "Cutting a release" above + `lib/updateCheck.ts`). A failed download turns the pill into a red "Update failed" retry. There's no session-dismiss anymore (the old `updateDismissed` "open the download page" behavior is gone — the button now DOES the update and disappears once you're on the new version, VS Code-style). The check + download state is a module-level singleton in `useUpdateCheck.ts`, so the dock button and Settings → Updates share one in-flight download; `AppDock` renders one instance at the app level and **persists across section switches** (not remounted).
- **Settings is a windowed MODAL** (`.settings-modal`/`.settings-overlay` sit over the base `.modal`/`.modal-overlay` — a centered, dimmed, blurred backdrop + bordered/rounded/shadowed card, just widened to `min(94vw,940px)` for the layout; reverted 2026-07-15 from a brief full-screen phase). It's a **two-column layout** (`.settings-layout`): a left nav (`.settings-nav` — the "Settings" title, the General / Usage / API Keys items, and the **cloud account block pinned at the nav's BOTTOM** via `margin-top:auto`: sign out when signed in, or a Sign in button that opens the shared `CloudLoginSheet`) beside a scrolling content panel (`.settings-panel` → `.settings-panel-inner`, max-width 640). Header = a close × top-right (NOT a window-drag region — a modal must not drag the OS window); footer = Reset / Cancel-Save (`.settings-bar-inner`). Both the dock's and Settings' "Sign in" route to the same sheet.
- **Native "Apps" menu** (`src-tauri/src/main.rs`, in the `.menu` closure): a macOS menu-bar submenu with Code/Kanban/Chat/Models (same order as the dock switcher — reorder both together) that emits `switch-section` (payload = section name); `App.tsx` listens and calls `setSection`. The `.item()` order in the `SubmenuBuilder` is the display order (the `section_*` item declarations above it can stay put). Built by **merging** into the OS-default View submenu (never append a 2nd "View" — that was the duplicate) and inserting Apps at index 4. Menu accelerators/events only fire reliably in the packaged WKWebView app, not the Vite preview.
- **Cloud login (`CloudLoginSheet.tsx`)**: OAuth (Google/GitHub) on top → "or" → email/password, with a Sign in ↔ Create account **toggle** (real sign-up via `signUpWithPassword` → Supabase `/auth/v1/signup`, with a "confirm your email" path). No user-facing "OpenRouter" wording anywhere (removed from the sheet + model picker); it's an internal implementation detail only.

### 🚪 First run / onboarding — OLLAMA-FIRST; the cloud upsell lives in the model picker (owner decision 2026-09-24)
**Don't reintroduce a cloud choice into onboarding.** v1.9.x (2026-08-14, `fb03c66`) replaced the Ollama walkthrough
with a two-card "Use ChatOSS Cloud vs Set up Ollama" chooser; cloud sign-ups did NOT follow, and the owner reverted it
in v1.28.2: first run exists to get a free local model chatting as fast as possible, and the push to cloud is a set of
"little things" instead. The pieces:
- **`OllamaSetup.tsx` is Ollama-only**, one focused screen per `SetupStatus`: `not-installed` → "Install Ollama to get
  started" (Download Ollama for <OS> → Open Ollama), `not-running` → "Start Ollama" (+ `ollama serve`), `offline` →
  "Can't reach Ollama". Kept: the BYOK shortcut card (only when API-key models exist) and ONE quiet footnote —
  "Already have a ChatOSS Cloud plan? Sign in" (`startCloudLogin`, hidden once signed in) — so an existing subscriber
  on a new machine isn't forced through Ollama (a paid user skips these screens entirely). Guarded by
  `onboardingSetup.test.ts` (asserts no sign-up/plan/price pitch on the screen).
- **Onboarding advances by itself** (`App.tsx` "Onboarding auto-advance" effect): while a setup status is showing (and
  not for paid cloud users) a CHEAP probe runs every 3s — `isOllamaReachableQuick`, an HTTP `/api/version` check of the
  configured host + the default port, NO process spawns — plus an ollama-binary check on window focus. The full
  `checkOllama` (UI → 'checking', lsof/netstat + binary probes) runs only when the answer CHANGES
  (`shouldRecheckOllama` in `lib/ollamaDetection.ts`, compared against `lastOllamaReachableRef`, which `checkOllama`
  records). A steady state never re-runs it — a leftover daemon with no install behind it is re-checked once, not in a
  loop (verified: 0 screen transitions over 10s while blocked). Tests: `ollamaSetupWatch.test.ts` (also covers
  `decideOllamaStatus`).
- **No models yet → a one-click download of `RECOMMENDED_LOCAL_MODEL` (`ornith-1.5:9b`, `lib/recommendedModel.ts`)**
  on BOTH the Chat and the Code no-models screens (`RecommendedModelDownload.tsx`, shared). It's also `DEFAULT_MODEL`
  (a fresh install's default), so the welcome card and the picker's "Default model · not installed · Pull" row agree
  (the old RAM-laddered gemma4 suggestion is gone). Ollama streams pull progress PER LAYER (weights, then the vision
  projector), so the card folds it into one monotonic overall % (`accumulatePullProgress`, pure + idempotent) against
  the known byte total, clamped below 100 until success; sizes are decimal GB like ollama.com (`formatBytes` elsewhere
  is binary). Browsing ollama.com stays a secondary link. If the recommended model changes, update the constants AND
  re-verify the tag with `/api/show` (tools + thinking + vision + context).
- **🔴 Pulling the ACTIVE model must re-resolve the context window.** The one-click download pulls the model that is
  already active (it's the default), so neither `activeModel` nor `ollamaState` changes — the gauge used to keep the
  pre-install null (DEFAULT_CONTEXT 4096, red at 100%+). `useChat.ts`'s resolve effect also keys on
  `activeModelInstalled`. (The turn itself always re-resolves at send.)
- **The picker is where cloud is sold** (`ModelSelector.tsx`): a user who CAN'T run cloud models (`!canRunCloud` —
  signed out or free) gets a trailing **"Cloud models" group** below their runnable models: the push card
  right under the label ("Create account" → `startCloudSignup` → `chatoss.ai/signup?desktop=1`, + "Sign in"; signed in
  → "Choose a plan" → `onUpgrade` → the Billing tab), then GREYED, non-selectable rows — the user's saved cloud models +
  curated flagships from the live public catalog (`lib/lockedCloudPreview.ts`, `LOCKED_CLOUD_PREVIEW_IDS`; stale ids are
  skipped — refresh occasionally) + any Ollama `:cloud` tags. Rows are compact single lines so the push stays in view in
  the 320px list. Only while the Cloud filter is on; hidden while a search matches none of its rows. **Paid users are
  unchanged** (saved cloud rows intermixed, never grouped). This is the one sanctioned "group": locked rows trail —
  the NEVER-cloud-grouped-first rule for runnable rows still stands. Every picker gets `cloudFullCatalog` (Connect too,
  since v1.28.2).
- **After a LIVE upgrade, the shortlist is seeded once** (v1.28.3, `lib/cloudShortlistSeed.ts` + two App.tsx effects):
  a paid picker lists only SAVED cloud models, so the greyed flagships a new subscriber just paid for would vanish.
  When the session observes the user go from definitively not-paid (signed out after the boot restore —
  `cloudBootDone` — or a loaded status with gate 'none') to paid, and the shortlist was EMPTY then, the leader window
  saves `lockedCloudPreview` of the TIER-GATED catalog (`cloudModels`; it waits while that's still the free-user
  fallback), broadcasts `savedModels`, and sets `chatoss.cloudShortlistSeeded.v1`. Owner-approved exception to "saved
  is opt-in", deliberately narrow: never for a session that has seen the user paid (`everPaid` — so a subscriber who
  emptied their list isn't re-seeded, even across sign-out/in), once per install, never touches the active model.
  Verified end-to-end with stubbed account endpoints (free→Plus with/without local models, paid-at-launch, re-upgrade).
- **🔴 `cloudDefaultModel`'s auto-default waits for the Ollama check** (`ollamaStatus !== 'checking'`): before, a cloud
  status + catalog that loaded before the Ollama model list made `models.length > 0` read false, and a PAID user WITH
  local models had their active model switched to a cloud one at launch. Guarded in `cloudShortlistSeed.test.ts`.
- **Every "Upgrade" / "Choose a plan" opens the Billing tab** (`handleCloudUpgrade` → `openCloudAccountPage` →
  `/account?tab=billing`; also the login sheet's buttons and `CLOUD_UPGRADE_URL`). The login sheet also offers "New to
  ChatOSS? Create an account" (the web login rejects unknown emails). **Web side:** every brand-new account (email OTP,
  OAuth, email link) lands on `/account?tab=billing&welcome=1` — the ChatOSS Cloud plans — see the web repo's
  `lib/post-auth-redirect.ts`. Guarded by `cloudSignupBilling.test.ts`.

### ☁️ ChatOSS cloud auth (Supabase) — WEB-CENTRIC flow + its 🔴 gotchas (`src/lib/cloud.ts`)
Auth is **web-centric** (like Ollama), because **there are no free cloud plans** — the entire point of signing in is to buy a plan. The desktop does NOT sign in itself; it opens the browser to `chatoss.ai/login?desktop=1` (`startCloudLogin`). The user signs in + picks a plan + pays **on the web** (the sibling `chat-oss-web-app` repo owns the Supabase project `wljvzhilmxoavlxjuhaw`, schema, auth triggers, Stripe billing, and the Google/GitHub provider config). The web then **hands a session back** to the desktop: it mints a single-use code (`/api/desktop/link`) and opens `chatoss://auth?code=…`; the deep-link handler passes it to `exchangeDesktopCode`, which POSTs to `/api/desktop/exchange` and gets back a **real Supabase session** (access + refresh tokens the web mints server-side via `admin.generateLink` + `verifyOtp`) and `saveSession`s it to `cloud-session.json`. Cloud models unlock automatically because the handoff refreshes `/api/me/status`.
- **🔴 The deep-link payload is an ARRAY of URL strings (don't regress).** `tauri-plugin-deep-link` v2 emits **`deep-link://new-url` with a payload of `string[]`** (`vec![url]` / `RunEvent::Opened { urls }`), NOT a bare string and NOT a `{ url }` object. `App.tsx` must normalize `event.payload` to `string[]` and process each; reading `event.payload.url` returned `undefined` and silently dropped every callback ("froze" — fixed 2026-07-13). The `chatoss://` scheme is registered via `tauri.conf.json` → `plugins.deep-link.desktop.schemes` (→ Info.plist `CFBundleURLSchemes`); Rust just needs `.plugin(tauri_plugin_deep_link::init())`, no manual `on_open_url`. Two deep-link shapes: **`chatoss://auth?code=`** = the web→desktop handoff (primary, `exchangeDesktopCode` → real tokens), **`chatoss://auth/callback?code=`** = the desktop-native PKCE completion (see below).
- **The web hand-off is triggered by intent:** the Stripe `success_url` is `/account?upgraded=1`, and `/login?desktop=1` sets a `chatoss_desktop` cookie — `app/account/desktop-handoff.tsx` auto-fires `chatoss://auth?code=…` when it sees either (plus a manual "Open ChatOSS desktop app" button). That's the "unlock automatically after paying" path.
- **🔴 After the handoff, re-poll the plan — don't wait for the 5-min interval (post-upgrade latency fix, 2026-07-14).** The web app mirrors Stripe into its `subscriptions` DB **asynchronously** (its webhook lands seconds-to-minutes after checkout), and `/api/me/status` reads that mirror. So immediately after `exchangeDesktopCode`, a single `refreshCloudStatus()` often still sees `free`, and the plan would otherwise stay wrong until the next 5-minute status poll (the "Settings showed Free for ~3 min after upgrading" bug). Fix: the deep-link handler (and the PKCE callback) call **`pollStatusAfterHandoff()`** in `App.tsx`, which runs **`pollAccountStatusUntilPaid`** (`lib/cloud.ts`) — re-check `/api/me/status` every 5s for up to 90s until `plan !== 'free'`, updating `cloudStatus` on each snapshot, then refresh the cloud model catalog. A shared cancel-token (`handoffPollRef`) means a newer trigger supersedes the old loop. There's also an **app-focus backstop** (throttled ~20s) that runs the same poll, for when the user upgraded in the browser and returned to the app without the auto deep-link firing. The loop's control flow lives in the dependency-free **`lib/statusPoll.ts`** (`pollUntil`) so it's unit-testable without the Tauri/Vite module graph (see the `npx tsx` test approach). The web side ALSO got faster (see the web repo's AGENTS.md): `checkout.session.completed` now upserts the plan immediately and `/api/me/status` falls back to a live Stripe lookup — but the desktop re-poll is the robust, self-contained half.
- **🔴 That poll must NEVER downgrade an already-paid gate mid-poll, and a transient status blip must NEVER sign the user out (fixed 2026-07-14).** The picker disables cloud rows unless `cloudSignedIn && cloudGate !== 'none'` (`ModelSelector.tsx`), and `cloudGate = cloudStatus?.tier.cloudModelGate ?? 'none'` — so anything that flips `cloudStatus` to a free/`none`-gate snapshot (or nulls it) makes a saved cloud model **unclickable** ("clicking does nothing"). Two ways the focus/5-min poll used to do exactly that, both now closed: (1) `pollStatusAfterHandoff`'s `onStatus` set `cloudStatus` for **every** snapshot, so an intermediate `free` sample clobbered a paid gate — now it's a functional update guarded by `isPaidPlan(prev) && !isPaidPlan(status)` (a non-paid sample while already paid is "not there yet", not a downgrade; this poll only ever catches an UPGRADE, so real downgrades are left to the next explicit refresh/restart). (2) `getAccountStatus` (`lib/cloud.ts`) cleared the session on **any** `/api/me/status` failure — now it distinguishes a genuine 401 (`reason:'expired'`, clears) from a network/5xx blip (`reason:'transient'`, keeps last-known-good); `refreshCloudStatus` no-ops on `'transient'`, and `pollUntil` treats a transient sample as `undefined` = retry (not `null` = stop), so a blip during the poll no longer ends as `'signed-out'`. Switching sections/conversations never touches `cloudStatus` (App.tsx owns it and stays mounted) — the poll is the only thing that mutates it, so keep these guards intact.
- **Dormant but intact — desktop-native auth (`signInWithPassword`/`signUpWithPassword`/`signInWithOAuth` + `exchangePkceCode`).** These still exist and work (the app can mint its OWN Supabase session directly), but the login sheet no longer exposes them since native sign-in bypasses the billing funnel (a user would land signed-in but Free with no way to pay). If you ever re-expose OAuth: it's **PKCE** — `signInWithOAuth` persists a `code_verifier` (`pkce-verifier.txt`) and sends `code_challenge`+`code_challenge_method=s256` on `/auth/v1/authorize`; **without the challenge Supabase falls back to the implicit flow and returns tokens in the URL `#fragment`, which a custom-scheme deep link can't carry — sign-in silently stalls.** Encoding is byte-identical to `@supabase/auth-js`.
- **🔴 Owner/dashboard prerequisites the code can't satisfy:** (1) **Supabase → Auth → URL Configuration → Redirect URLs** must include `chatoss://auth/callback` (only needed for the dormant native OAuth path). (2) **Google Cloud Console → OAuth consent screen** App name = ChatOSS (fixes the "Sign in to wljvz…supabase.co" branding) — and note an app in **Testing** status only lets listed **test users** sign in. (3) Email sign-up hit "Database error saving new user" from an **orphaned FingoChat `on_auth_user_created` → `handle_new_user()` trigger** inserting into a since-dropped `public.profiles`; fixed by `chat-oss-web-app/supabase/migrations/0002_drop_legacy_fingochat_signup_trigger.sql` (run in the SQL Editor). ChatOSS defines **no** `auth.users` trigger of its own.

---

## 📦 The .aip app architecture (`lib/aip.ts`, `lib/externalApps.ts`, `lib/appRuntime.ts`, `src/apps/`, `src/docs/`, `docs/architecture.md`)

ChatOSS is an OS; every dock section is an installed **app**. Third-party apps travel as **.aip files** ("AI Program") — **a .aip IS a zip archive of a folder of vanilla HTML/CSS/JS with an `app.json` manifest** (like .ipa/.apk are zips). There is exactly ONE format (v1, shipped 2026-07-16 — the old JSON data-bundle format is GONE, no back-compat by owner decision). **The full OS contract lives in `docs/architecture.md`**; this summarizes what ships.

- **The pipeline, end to end (all real, all verified):** drop/pick a `.aip` in the Apps app → `parseAipBytes` (`lib/aip.ts`: fflate unzip, junk + shared-root stripping, manifest validation via `lib/appManifest.ts`, icon → data URL, 20 MB unpacked cap, `builtIn` forced false, `com.chatoss.*`/section ids reserved, **ids enforced lowercase** — they become aip:// URL hosts) → `installExternalApp` (`lib/externalApps.ts`: record {manifest, files as base64, iconDataUrl} → SQLite domain `external_apps`; light entry {id, name, icon} → the registry) → a **dock pill with the app's icon** appears (letter fallback when icon-less) → clicking it sets `externalAppId` in App.tsx and `AppRuntimeView` mounts the app in a sandboxed iframe OVER the section content (sections stay mounted underneath). Same-id install = **update in place — with a capability-diff prompt**: `manifestAdditions` compares the installed vs incoming manifest and any NEW capability/data-key/global-tool triggers an `app-update` approval listing the additions (scoped to the incoming version; the modal deliberately offers no "always"); deny aborts the update. Remove (Apps manager, confirm) deletes record + registry entry + registered tool defs; scoped data + grants survive for reinstall. Export rebuilds the zip from the stored files.
- **🔴 The aip:// protocol serves app files as REAL URLs on desktop** (`src-tauri/src/aip.rs`, registered in main.rs via `register_uri_scheme_protocol`): `aip://<app-id>/<path>` reads the SQLite record directly in Rust (via `db::read_item`), serves proper MIME + `Access-Control-Allow-Origin: *` + `no-store`, and injects the bridge proxy into every text/html response. So `<script src>`, images, CSS `url()`, and `fetch('data.json')` all resolve naturally — no inlining. The srcdoc-inline path in `lib/appRuntime.ts` remains ONLY as the browser-preview fallback (`hasDesktopBridge()` picks). **The proxy script is one file, two consumers**: `src/lib/appBridgeProxy.js` — Rust `include_str!`s it, appRuntime imports it `?raw`; keep it dependency-free ES5-ish with no literal `</script` sequence. The postMessage protocol is SESSIONLESS (`__chatoss: 'v1'`, parent routes by `event.source`).
- **The registry** (`lib/appRegistry.ts`) is the OS's installed-apps table: one `AppDescriptor` per built-in module PLUS one entry per installed .aip (`{module: appId, origin: 'external', name, icon}`), persisted in `chatoss.apps.v1` (localStorage). `useInstalledApps()` feeds the dock (`SectionSwitcher` renders built-in glyph pills + external icon pills; order — now `string[]` incl. app ids — stays in `chatoss.sectionOrder.v1`) and the Apps manager. The heavy file payload NEVER enters the registry — it lives in `lib/externalApps.ts` (which self-initializes at import and reconciles the registry).
- **🔴 Built-in apps are PERMANENT (owner decision, 2026-07-16).** Everything in `APP_DESCRIPTORS` is hardcoded into ChatOSS and can NEVER be deleted — only hidden from the dock (still reachable from the native Apps menu). `loadRegistry` force-heals every descriptor into the registry and now also PRESERVES `origin:'external'` entries. Deletion exists ONLY for .aip installs: `isAppDeletable()` gates Remove; `unregisterExternalApp()` refuses built-ins. Don't re-add an uninstall path for built-ins.
- **🔴 The sandbox + bridge (`lib/appRuntime.ts` + `lib/appBridge.ts`).** `launchApp` assembles the srcdoc: the app's own `<script src>`/`<link rel=stylesheet>` tags are inlined IN PLACE (attrs like `type="module"` preserved — author's load order kept), binary assets (images incl. SVG, fonts) become data URLs with `src`/`href`/CSS-`url()` references rewritten, and the bridge proxy script is injected FIRST (top of `<head>`). Iframe is `sandbox="allow-scripts"` (NO allow-same-origin). **Callbacks cross the postMessage boundary**: function-valued args (`onToken`, `onToolCall`, `data.onChanged` handlers) become markers the parent hydrates into invoke-back functions **with awaited return values** (so `onToolCall` answers the model), and `AbortSignal`s bridge as abort messages. Results posted back are sanitized (functions stripped) so structured clone never throws. `files.writeFile` accepts string OR binary (ArrayBuffer/TypedArray/Blob → base64 → `export_data_b64` in Rust — the binary siblings `import_data_b64`/`export_data_b64` exist for zips/PDFs). Verified end-to-end in the browser preview via a self-testing app: scopedData round-trip, approval-gated `data.set`, `data.onChanged` parent→app callback, `manifest.get`, and `chat.runTurn` with live `onToken` streaming all PASS.
- **🔴 External chats are tool-isolated.** The bridge's `chat.runTurn` passes `advertiseGlobalTools: false` for external apps: their model calls see ONLY the tools the app passes + its scoped tools — never the user's MCP tools or built-in app tools (both a security boundary and what makes `onToolCall` names predictable; scoped tool names are NOT prefixed anymore). Apps with `chatApi` can build an in-app picker via `chat.listModels()` (credential-free rows: opaque id/name/source/capabilities/context/availability) and seed it from `chat.getDefaultModel()`; App.tsx mirrors installed locals + saved cloud + user-key model ids into `lib/chatApi.ts`, but never keys/tokens/account details/unsaved catalog entries. Persist the selected id per app project and pass it to `runTurn({ model })`. Approval (`lib/approvals.ts`) gates: `data.set` per declared key (what/why quoted), `tools.register`, `fileAccess` (first use), `terminal` — **scoped per command PREFIX** (first word: "Allow always" for `git` never covers `rm`; the modal says so). `chatApi` + `fileDrop` are declare-only (no prompt). **Grants are inspectable**: `listGrants(appId)`/`revokeAllGrants(appId)` back the Apps manager's per-card Permissions panel (rows + "Reset permissions").
- **🔴 The `webview` capability (v0.6.5) — an OS-ENFORCED navigation firewall.** A .aip app declaring `"webview"` + a non-empty `"webviewAllowlist"` (bare domains; subdomains match) can call `window.chatoss.webview.open({url})` to open a REAL top-level `WebviewWindow` — NOT an iframe, so sites that send `X-Frame-Options`/`frame-ancestors` load fine (the exact thing a sandboxed-iframe app can't embed). The firewall is enforced IN RUST (`main.rs` `open_webview` → `WebviewWindowBuilder.on_navigation` returns false for any host not on the allowlist, so in-page link clicks + redirects to off-list hosts are cancelled by the OS). It's a true boundary app JS can't widen: `lib/appBridge.ts` sources the allowlist ONLY from the manifest, never from app args. The child window gets a fresh label absent from every capabilities file → it inherits NO Tauri IPC (just a browser view). `webview.close({id})` closes it. This is the ONLY honest way to build a browser/kiosk/kid-safe app — a JS allowlist inside the sandboxed iframe is NOT a security boundary. Client half: `lib/webviewApi.ts`; proxy namespace added in `lib/appBridgeProxy.js`.
- **🔴 Native-surfaces program: ONE registry-driven capability pattern + a three-tier trust model (v0.6.7+, see `docs/native-surfaces-roadmap.md` + `docs/native-surfaces-phase0-trust-model.md`).** `src/lib/capabilities.ts` is the SINGLE SOURCE OF TRUTH for every capability's `label`/`short`/`blurb`/`risk`/`gating` (`declare` = no prompt · `prompt` = first-use approval · `allowlist` = manifest list enforced in Rust). `appManifest` validation (`ALL_CAPABILITIES`), `ApprovalModal` labels, the `externalApps` update-diff, and the install-disclosure screen ALL derive from it — never hand-maintain a capability list elsewhere. **Adding a capability = one `AppCapability` union member + one registry entry (the `Record<AppCapability,…>` is TS-exhaustive, so tsc forces it) + one `appBridge` guard (+ `appBridgeProxy.js` namespace + a `lib/<name>Api.ts` host helper) + (for `allowlist`/native) one Rust command in `generate_handler!` or a `.plugin(...)`.** **Trust tiers:** built-in (pre-approved) · external-**untrusted** (default; prompt-gated per the stricter posture) · external-**trusted** (a deliberate confirm toggle on the Apps-manager card → `approvals.ts` auto-allows that app's DECLARED prompt-caps as a pure live flag, but NEVER `terminal` (keeps per-command consent) or the escalation gates `app-update`/`app-install`, and trust can NEVER widen a Rust-enforced allowlist/SSRF boundary). **Fresh external installs** show an install-disclosure screen (`requestInstallConsent` → `ApprovalModal` `kind:'install'`) listing every requested capability/allowlist before the app enters the dock. Test native capabilities via `scripts/native-smoke.sh` + `dev/native-selftest`.
- **🔴 THE FOUR DOC SURFACES — when you add or change a capability, an API, a manifest field or an approval rule, update ALL FOUR in the SAME change (2026-08-17, after the Create agent twice shipped without knowing about new APIs; re-stated 2026-08-21 after an audit found each surface had drifted).** The Create agent learns the platform from these four, and anything present in only some of them is INVISIBLE to it — the user then reports "the Create agent doesn't know about the update" and we ship another patch. 🔴 **The canonical four (this list, and only this list — earlier revisions of this file named three different "fourth surfaces" in three different bullets, which is how each of them ended up stale):** **(1) `src/docs/aiGuide.ts` (`AI_BUILD_GUIDE`)** — the full .aip contract as prose: the manifest `capabilities` table row, a `###` section with the exact API + a runnable code sample, and the Permissions-model bullet list. **(2) `src/docs/docsIndex.ts`** — BOTH the `keywords` blob on the `DOCS_PAGES` entry (so `search_docs("drive")` matches) AND the `AIP_GUIDE_SUMMARY` condensed list (one line per capability: manifest name + API surface + prompt behaviour + "Call search_docs(\"<name>\") for the full section"), AND `CAPABILITY_API` (a `Record<AppCapability, string>`, so tsc forces an entry). **(3) `src/docs/DocsSection.tsx`** — the in-app Docs UI: its own `CAPABILITY_API` record, the capability matrix, the manifest/permissions tables, and an `api-*` page for any genuinely new namespace. **(4) `src/code/projectContext.ts` (`AIP_PLATFORM_HINT`)** — one `'• …'` line in the same style (manifest declaration + exact API + gotchas). `docs/architecture.md` is the OS contract and is ALSO worth updating, but it is not one of the four agent-facing surfaces — it is not in any agent's prompt. 🔴 **Verify before shipping:** `npx tsx src/docs/docsTruth.test.ts` (the anti-drift test — see the next bullet), plus `grep -c <name> src/docs/aiGuide.ts src/docs/docsIndex.ts src/docs/DocsSection.tsx src/code/projectContext.ts` must be ≥1 in EACH of the four (the old version of this grep listed only three files, so DocsSection.tsx was routinely missed). A sub-agent that "finished" without touching all four has NOT finished (2026-08-17: two sub-agents reported done while the doc files never changed, the engine merged near-empty work, and the Create agent shipped blind).
- **🔴 `src/docs/docsTruth.test.ts` — the anti-drift test, and the reason the whole bug class cannot come back (2026-08-21).** Prose can't be verified, but the load-bearing parts can, and those are exactly the parts that become defects in every generated app. It loads the SHIPPED artifacts — `AI_BUILD_GUIDE`, `DOCS_PAGES`+`AIP_GUIDE_SUMMARY`, DocsSection.tsx's source (its prose lives in JSX, so the file IS the artifact), and the REAL assembled Create prompt from `buildCodeSystemContent({ isCreate: true })` — and checks four things: **(a)** every `window.chatoss.<ns>.<method>` any surface mentions resolves to a real function on the object `buildAppBridge()` returns, or on the client-side conveniences the vm-loaded `appBridgeProxy.js` adds (`webview.mount`, `terminal.mount`); **(b)** every capability name any surface uses is a member of `appManifest.ts`'s `AppCapability` union (parsed from the source — deliberately NOT `ALL_CAPABILITIES`, which is a second mirror that can itself lag); **(c)** every tool name promised to the Create agent is in `HANDLED_CODE_TOOL_NAMES`; **(d)** no surface mentions the deleted Auto app. It also pins the specific falsehoods the 2026-08-21 audit found, because a generic check cannot catch a WRONG-but-real claim ("boards cannot create boards" names only real methods). Against the pre-audit docs it fails 27 assertions. When a doc surface legitimately has to NAME something that does not exist (the Create prompt says "there is no `delete_file` tool"), add it to `COUNTER_EXAMPLES` — the test then REQUIRES the prose to actually disclaim it, so the list can never be used to silence a real falsehood.
- **🔴 The `notifications` capability (v0.6.7).** A .aip declaring `"notifications"` calls `window.chatoss.notifications.send({title, body})` → the Rust `notify` command (`tauri-plugin-notification`, registered in `generate_handler!` + `.plugin(...)`, capability `notification:default`). Prompt-gated on first use (a trusted app auto-allows). No per-app OS boundary to enforce in Rust (unlike webview) — the gate is ChatOSS's approval prompt — so the command is a thin pass-through that also owns the macOS system-notification permission. Client half: `lib/notificationsApi.ts`; proxy namespace in `lib/appBridgeProxy.js`.
- **🔴 The `clipboardRead` / `clipboardWrite` capabilities (v0.6.7+).** TWO SEPARATE capabilities on purpose (trust model §2): `"clipboardWrite"` lets a .aip call `window.chatoss.clipboard.writeText(text)`; `"clipboardRead"` lets it call `window.chatoss.clipboard.readText()`. Split so a copy-out app never also gains read of whatever the user last copied (e.g. a password) — declare only what you use. **SILENT (`declare` gating): no install warning, no first-use prompt** (owner consent-policy revision 2026-07-22 — see the next bullet); write = low risk, read = medium. Rust commands `clipboard_write_text` / `clipboard_read_text` (`tauri-plugin-clipboard-manager`, `.plugin(...)` + `generate_handler!` + capability `clipboard-manager:default`) are thin pass-throughs. `writeText` resolves `true` / `readText` the text; a disabled cap rejects. The user-facing control is the per-app Permissions modal (next bullet), enforced by `capOff` in `appBridge`. Client half: `lib/clipboardApi.ts`; proxy namespace in `lib/appBridgeProxy.js`.
- **🔴 Consent policy (revised by owner 2026-07-22) + the per-app Permissions modal.** Install-disclosure screens and first-use prompts are reserved for GENUINE machine/data-access risk — only the `prompt`-gated caps **`terminal`, `fileAccess`, `notifications`**. `installDisclosureLines` (`lib/capabilities.ts`) filters to `gating === 'prompt'`, so an app requesting only conveniences (clipboard, webview, chat/search) installs with NO screen at all. Everything else is `declare` (silent) or `allowlist` (Rust-bounded, e.g. webview). **BUT every declared capability stays user-controllable any time:** the **⋯ options menu → Settings** on an installed app's sidebar row (`AppsSection.tsx` → `.apps-caps-modal`) opens a Permissions modal with an on/off switch per capability (label/blurb/risk from the registry; webview shows its allowlist). OFF persists a `'denied'` whole-capability grant via `approvals.setCapabilityEnabled` (read back by the sync `isCapabilityEnabled`); the bridge's `capOff(cap)` (`lib/appBridge.ts`) gates EVERY capability method on declared-AND-enabled, so a turned-off cap is refused on the next call — no restart. The grant cache is warmed at `approvals` module load so the synchronous check is reliable when an app launches. (`getCapabilityStates` backs the modal.) The stricter Phase-0 D3 posture — notifications/clipboard-write "always prompt" — is SUPERSEDED for clipboard by this revision; the roadmap/phase-0 docs note it.
- **🔴 The `hostHttp` capability (v0.6.7+) — no-CORS HTTP bounded by an allowlist + a Rust SSRF guard.** A .aip declaring `"hostHttp"` + a non-empty `"httpAllowlist"` (bare domains, subdomains match — same match as webview, reusing `webview_url_allowed`) can call `window.chatoss.http.request({url, method, headers, body})` → `{status, headers, body}` with NO CORS (a sandboxed iframe can't). `allowlist`-gated (no prompt; the list IS the boundary, shown + toggleable in the Permissions modal). Enforced entirely in the Rust `http_request` command (`main.rs`, reqwest — NOT tauri-plugin-http, so the per-.aip allowlist + guard are fully under our control): (1) http/https only; (2) host must be on the manifest allowlist (passed by the bridge, never app args); (3) resolve + **SSRF guard `http_ip_blocked`** rejects loopback/private/link-local/CGNAT/unspecified/reserved/multicast + IPv6 equivalents + IPv4-mapped (so `localhost`/`169.254.169.254` are refused even via a listed domain that resolves there); (4) the connection is **pinned to the vetted IP** via reqwest `.resolve_to_addrs()` (anti DNS-rebind; TLS still validates the hostname cert); (5) **redirects OFF** (a 3xx could jump off-allowlist/to an internal IP) — the app gets the 3xx + Location; (6) 30s timeout + 25 MB cap. Client half: `lib/hostHttpApi.ts`; proxy `http: makeProxy('http')`.
- **🔴 The `globalShortcut` capability (v0.6.7+) — system-wide hotkeys.** A .aip declaring `"globalShortcut"` + a non-empty `"shortcuts"` list (accelerators, e.g. `"CmdOrCtrl+Shift+K"`) calls `window.chatoss.shortcuts.register(accel, cb)` / `.unregister(accel)`. `prompt`-gated per accelerator (first registration prompts, `always` per accel) — a system-wide hotkey is a real OS effect, tiered with notifications; the manifest `shortcuts` list bounds WHICH accelerators are registerable (checked in the bridge, never app args). Rust (`main.rs`): `register_global_shortcut` uses the plugin's `on_shortcut` to install a per-accelerator handler that `emit`s `global-shortcut://fired` (the accel string) on key-DOWN; `unregister_global_shortcut` releases it (`tauri-plugin-global-shortcut`, `.plugin(Builder::new().build())`, capability `global-shortcut:default`). Client (`lib/shortcutsApi.ts`): a module-level `listen('global-shortcut://fired')` routes the fired accel → the registering app's callback (accel→cb Map); the bridge tracks the app's accels and **unregisters them in `dispose()`** (they fire even when backgrounded, so a dead-iframe callback must not linger — shortcuts live only while the app is open; background exec is a later phase). Proxy `shortcuts: makeProxy('shortcuts')` (the callback rides the standard cb-marker path).
- **🔴 The `openExternal` capability (v0.6.7+) — hand a URL to the default browser/mail client.** A .aip declaring `"openExternal"` calls `window.chatoss.openExternal.open(url)`. `allowlist`-gated (no prompt): the manifest `openExternalAllowlist` (http/https hosts, subdomain match via `webview_host_allowed`) + a scheme restriction ARE the boundary, enforced in the Rust `open_external` command (`main.rs`): **http/https (host on the allowlist) or `mailto` ONLY — never `file://` or a bare local path** (an app can't launch a local executable), off-allowlist hosts refused. Uses `Shell::open` (deprecated in favor of tauri-plugin-opener but kept — the shell plugin is already set up and `Shell::open` passes a `None` scope, so OUR checks are the boundary, not the plugin's; `#[allow(deprecated)]`). `openExternalAllowlist` is OPTIONAL (a mailto-only app needs no hosts). Client `lib/openExternalApi.ts`; bridge `openExternal.open` (allowlist from manifest only); proxy `openExternal: makeProxy('openExternal')`. **This is the last Phase-2 capability — Phase 2 is complete.**
- **🔴 The `background` capability (Phase 3) — scheduled tasks that run while the app's window is closed.** A .aip declares `"background"` + a non-empty `backgroundTasks: [{id, name?, description?, trigger}]` (`appManifest.ts`), where `trigger` reuses the (now-deleted) Auto app's `AutoTrigger` (`manual | interval{minutes} | daily{hour,minute} | weekly{weekday,hour,minute}` — interval floored at 5 min by `computeNextRunAt`, reused verbatim from `auto/types.ts`). Validation couples `"background"` ⟺ a non-empty `backgroundTasks` (each requires the other), caps at `MAX_BACKGROUND_TASKS_PER_APP` (8), and rejects duplicate ids within an app. Registry entry (`lib/capabilities.ts`): `prompt`-gated + `risk: 'high'`; `installDisclosureLines` special-cases `background` to spell out each task's schedule (e.g. "Sync inbox (Every 30 min)") since the declared set is objects, not a string allowlist. **The host scheduler (`lib/useBackgroundTasks.ts`) was modeled on the deleted Auto app's `useAutomations` — it is now the app's ONLY scheduler**: a 30s `setInterval` + a window-focus listener + a 4s startup pass fire due tasks; `computeNextRunAt` is reused verbatim; per-app×task scheduling state (`nextRunAt` + a capped runs history) persists in the EAGER SQLite domain `background_tasks` (small metadata the scheduler needs in full at startup, like the retired `automations` domain); every fire runs on ONE globally-serialized chain — never more than one run at a time across ALL apps — so two first-use consent prompts can't race each other, and a task already queued/running drops a duplicate fire request; reconciling declared tasks against persisted state is gated on `externalApps.isExternalAppsReady()`, because reconciling against the still-loading app list would read every installed app as "uninstalled" and wipe runs history on every launch. 🔴 **The hook is mounted EXACTLY ONCE, in `App.tsx`, and its `BackgroundStore` is passed down as a prop** (into `AppsSection`) — calling `useBackgroundTasks()` again anywhere mounts a SECOND independent scheduler that double-fires every task. **The headless run path**: `lib/backgroundApi.ts`'s `runHeadlessBackgroundTask` calls `appRuntime.launchApp(folder, {headless:true})` — an offscreen 1×1, `opacity:0`, `pointer-events:none` iframe (deliberately NOT `display:none`, which can stop a frame from running at all) that still boots and runs JS — then awaits the app's `window.chatoss.background.onTask` handler (invoked host-side via the runtime-only `bridge.runBackgroundTask`) within a `DEFAULT_BACKGROUND_BUDGET_MS` (60s) budget before force-disposing the session win/lose/timeout. Because the HOST scheduler's timer fires the run (not the app's own `setInterval`), this dodges the WKWebView background-timer throttle the Auto app's scheduler already had to work around — the SCHEDULER fires, not the app's own timers. 🔴 **The whole app boots fresh on every headless run** (index.html top to bottom, no window) — apps must gate load-time side effects (auto-running checks, sounds, notify-on-mount) on `window.chatoss.background.isHeadlessRun()`. **Headless capability matrix** (the `headless` guards in `appBridge.ts`): WORKS — `data`/`scopedData`, `http`, `chat`, `web`, `notifications`, `clipboard.writeText`, scoped tools; REFUSES — `webview` (open/embed/navigate), all of `files` (dialogs/read/write/drop), `shortcuts.register`, `terminal`, `clipboard.readText` (a scheduled silent clipboard read is a spyware vector), `openExternal.open`, and GLOBAL `tools.register` (the session dies within the run budget, so publishing a global tool would be meaningless and could clobber the visible session's registration). **The Apps manager's "Background activity" section** (`AppsSection.tsx`) lists every installed app's declared tasks, grouped by app, each with its live schedule (`describeTrigger`), status (off / running / next-run-in / manual), a last-run badge + one-line summary, an expandable runs history, and a **Run now** button (disabled when off or already running) wired to `backgroundStore.runNow(appId, taskId)`; it stays live against the per-app Permissions toggle via `approvals.subscribeCapabilityGrants` — flipping `background` off in the Permissions modal updates the Activity view's status and disables Run-now the same instant it stops the scheduler.
- **🔴 Consent-modal hardening (Phase-3 test findings; applies to EVERY capability prompt, not just `background`).** `ApprovalModal` (`src/components/ApprovalModal.tsx`) is **non-dismissable**: there is no backdrop-click-to-deny and no Escape-to-deny (`role="alertdialog"`; only its own Deny / Allow-once / Allow-always buttons resolve it) — because a `'denied'` decision **persists as a permanent capability off-switch** (`approvals.setCapabilityEnabled`), so an accidental click-away used to silently turn a capability off forever. **Approval requests now QUEUE** (`approvals.ts`'s `pendingQueue`, a FIFO) instead of the old behavior of resolving whatever prompt was already showing as `'denied'` the instant a new one arrived — background-task fires create prompts asynchronously (e.g. two tasks going due back to back), and that old behavior could silently deny a DIFFERENT pending prompt the user never even saw. Any decision except `'once'` (`'always'`/`'denied'`/`'session'`) auto-resolves every other QUEUED request for the same app×capability×scope (`'once'` doesn't — it applies to a single call only), so the user is never asked the same question twice in a row. 🔴 **While ANY prompt is pending, every running app session's embedded native web views are PARKED**: `ApprovalModal` calls `session.setObscured(true)` on every active session (`getActiveSessions()`), flipping the bridge's internal `appObscured` flag so `effectiveVisible()` (`appVisible && !appObscured`) goes false — a native embedded webview floats above ALL DOM, including the modal overlay, so an unparked view during a live embed rendered BEHIND the approval prompt: an invisible, unanswerable dialog stuck behind a click-blocking backdrop. Un-parked the instant the queue empties; composes with (doesn't override) `setVisible`'s foreground/background parking. Embedded views are also **CLIPPED to their owning app's iframe rect**: `appBridge.ts`'s `toWindowRect` intersects the requested rect with `getFrameRect()` and returns `null` (park fully offscreen) when the intersection is empty — a native view can't be CSS-clipped, so geometric intersection is the only honest way to stop a scrolled embed from painting over the host chrome (titlebar, dock).
- **🔴 EMBEDDED web views (Phase 1, v0.6.7) — real web pages INSIDE an app's layout, via Tauri `unstable` multi-webview (`Window::add_child`).** Extends the SAME `webview` capability + `webviewAllowlist` + `on_navigation` firewall as the pop-out `open` — an embedded view can never leave the allowlist. Rust commands (`main.rs`): `embed_webview` (add_child at a rect, `on_page_load` emits `embedded-webview-event` {id,url,loading}), `set_embedded_bounds`, `navigate_embedded`, `embedded_history` (back/forward/reload via `wv.eval`); `close_webview` closes embedded children too. Bridge (`lib/appBridge.ts` + `webviewApi.ts` + proxy): `webview.embed({url, rect})`/`setBounds`/`navigate`/`goBack`/`goForward`/`reload`/`on(id,cb)` + a client-side `webview.mount(element,{url})` helper (ResizeObserver + scroll/resize glue). **🔴 Coordinate translation:** the app passes a rect in ITS sandboxed-iframe viewport CSS px; the app can't know its iframe's on-screen position, so the HOST bridge adds the iframe's `getBoundingClientRect()` offset (`buildAppBridge(manifest, { getFrameRect })`, wired in `appRuntime.ts`). Logical px == CSS px, so no DPR math. **🔴 TWO load-bearing WKWebView gotchas (both bit during Phase 1 testing):** (1) a native child webview **floats above ALL DOM** — it can't be clipped (no rounded corners), nothing (modals, menus) can overlay it, and it does NOT hide when the app's iframe hides. So the bridge tracks embedded view ids and **closes them in `dispose()`** (fires when the app's session ends on navigate-away) — otherwise a view keeps painting over whatever app you switched to. If you add a "hide the app without disposing" path, hide/close the embedded views there too. (2) `window.chatoss.web`/`webview` are **JS Proxies (`makeProxy`) that return a callable for ANY property name** — probing "does method X exist?" ALWAYS says yes; calling an unreal one returns `"Unknown bridge method"`. Never infer the API surface by introspection (this fooled an in-app agent into "finding" nonexistent `web.embed`/`createTab` stubs). Reference browser built on all of this: `dev/pagecow/`.
- **🔴 App-published global tools EXECUTE while the owning app is open — and every engine advertises + dispatches them (same rule as MCP tools).** `globalToolsStore` keeps definitions persisted (`approvedBy: 'user'` = app-contributed; 'builtin' = Connect's MCP sync) plus a LIVE executor map: the bridge's `tools.register(def, handler)` attaches the app's handler after approval; session close detaches executors (definitions stay → callers get an honest "that app isn't open" error); uninstall removes definitions. The engine pattern (App.tsx chat, useKanbanChat, useModelsChat, useConnectChat; useChat Agent-mode-only with the read-only hard-block): spread `...appToolDefinitions()` next to `...mcpToolDefinitions()`, and add an `else if (isAppToolName(toolName))` branch dispatching `executeAppToolCall(toolName, JSON.stringify(call.function.arguments ?? {}))`. A new engine must do both.
- **🔴 Z-index contract: section content < `.app-external-overlay` (100) < `.modal-overlay` (200).** Approval prompts triggered by a RUNNING app must render above it — the modal overlay moved from z 50 to 200 for exactly this. Don't add section chrome above 100 or modals below the app overlay.
- **The Apps app** (`src/apps/AppsSection.tsx`, a `system` app — the OS control panel + builder): a LEFT-side dock app with a colorful tile now (owner decision 2026-07-20 — moved off the right-side utilities). ONE shared left sidebar for both tabs: the horizontal **Apps** / **Create** top nav (Store is a future task), then the active tab's list — Apps tab shows installed+built-in apps; **Create tab now hosts the FULL `CodeSidebar`** (projects + nested conversations + live agent status + parallel runs + ＋-new-chat + sort/rename/remove) since v0.6.5, because Create reuses the Code engine — remove/rename go through CodeSidebar's own menus, not a bespoke ×. AppsSection receives the `createEngine` (the Create-domain `useChat` instance, mounted in `App.tsx`) and passes it into `CreateSection`; project + conversation state lives entirely on that engine — the old `useCreateStore()` was deleted in 0.9.6. **Apps tab:** install bar (drop-anywhere via HTML5 file drop — `dragDropEnabled: false` in tauri.conf.json restores the web drop path; dragenter AND dragover both cancelled per the WKWebView rule; depth-counted overlay) + a Mac-style apps grid. Tiles open on click; the ⋯ button AND **right-click** (`onContextMenu` on `.apps-tile-wrap`) both open the manage menu — **owner ask 2026-07-20: right-click app management lives in the Apps app, NEVER on the dock** (a dock context menu was added and removed for this reason). The menu: Open / Export .aip / Permissions panel / **Show-in-dock toggle for BOTH built-in and external apps** (`setAppDockVisible` works for any registry entry; only right-side pinned utilities refuse hides) / Remove-with-confirm. **Create tab:** renders `CreateSection` (now 2 columns — [ CRUD agent | live sandbox preview ] + fullscreen + publish-locally; the project list column was REMOVED from it — owner ask 2026-07-20: no second sidebar stacked next to the Apps/Create nav). Built-ins are permanent (hideable from the dock, never deleted); Remove exists only for .aip installs. Apps lists itself as a tile too now (it's a real app), but excludes right-side utilities (Connect, Docs) which stay dock chrome.
- **The Docs app** (`src/docs/DocsSection.tsx`) is the developer + user documentation. **🔴 The docs/example non-drift rule:** there is ONE worked example in `src/docs/exampleApp.ts`: Sticky Notes — a complete 5-file app that establishes the default ChatOSS product shape `[project library | model-selectable CRUD agent | app canvas]`. The docs page renders those strings as a clickable file tree AND its Install/Download buttons run the REAL pipeline (`buildAipBytes` → `parseAipBytes` → `installExternalApp`), so the documentation IS the artifact. Most generated apps should preserve the first two columns and replace the right canvas. API pages (Storage / AI chat / AI tools / Files / Terminal) are written against `lib/appBridge.ts` — when the bridge changes, update those pages in the same change, and never document what doesn't work (e.g. `terminal.requestSession` handles don't cross postMessage — exec only; binary READS aren't supported — drops carry bytes instead).
- **🔴 STANDING RULE — every ChatOSS API/system/OS change ships with its docs in the SAME change (owner rule, 2026-08).** When you add or change ANYTHING in the .aip bridge (`lib/appBridge.ts`), the platform API registry (`lib/platformApi.ts`), the manifest (`lib/appManifest.ts`), capabilities (`lib/capabilities.ts`), the approval model (`lib/approvals.ts`), or the Rust command layer, you MUST update **the canonical four doc surfaces** in that same change — see "THE FOUR DOC SURFACES" above for the list and the verification steps. Do not restate the list here or anywhere else: three divergent copies of it are what let each surface rot. The Create agent must know about every capability the moment it ships — a capability that exists but isn't in those four surfaces is a bug, not a missing nicety.
- **🔴 `lib/platformApi.ts` — the machine-readable platform API registry (2026-08-21).** ONE structured description of the whole `window.chatoss` surface: per namespace, its `id`/`title`/`purpose`/`capability`, and per method a `signature`, `description`, and the `headless` / `prompts` / `mutating` flags (plus a per-method `capability` override for the namespaces that mix requirements — `documents.save` also needs `fileAccess`, `clipboard` splits read/write, `drive.exportTo`/`importFrom` also need `fileAccess`, `documents.base64ToBytes` needs none). It exists because prose drifts and a data structure can be tested: **`lib/platformApi.test.ts` holds it against the object `buildAppBridge()` really returns, in BOTH directions** — every entry resolves to a real function, and every real bridge method has an entry — so adding a bridge method without documenting it fails the suite. `window.chatoss.platform.apis()` returns it verbatim (structured-clone-safe plain data, no capability required) so the API Explorer app can render it and an agent authoring a .aip can query the live surface instead of trusting a stale doc; `platform.info()` sits next to it and reports the REAL host OS resolved host-side (an app must never sniff its sandboxed frame's userAgent to decide shell quoting). `apps.listApis()` is the app-to-app equivalent — every export/request surface on the OS, also capability-free. 🔴 When the bridge changes, the registry changes in the same commit: prefer it over the prose surfaces when the two disagree, and treat it as the input to the four doc surfaces rather than a fifth surface to maintain by hand.
- **🔴 Drive (the app was called "Files" until 2026-08-24) — ChatOSS-managed storage, distinct from `files` (design: `docs/drive-design.md`, approved 2026-08-21).** `window.chatoss.drive` is a real per-app directory tree the OS owns, under `<app-data-dir>/drive/<appId>/…`, with `_shared/…` for the cross-app space and `.trash/<appId>/…` for soft deletes — siblings of `app-dbs/` and `app-bundles/`. **🔴 The distinction app authors get wrong, and the one to keep stating: `files` is the USER'S REAL DISK (picker-gated, every path confined to a root the user granted); `drive` is the APP'S OWN OUTPUT (no picker, no prompt, browsable by the user in the built-in Drive section, and the thing the USER'S OWN cloud backup covers).** §6 of the design records why reusing `files` with a fixed root was rejected: it would either hand apps a "picked" root they never picked (breaking the invariant that every `files` path is user-consented) or fork one namespace into two rule sets — the same ambiguity that produced the `db.exec` / `db.open().exec` split. Capabilities: **`drive`** is declare-only (writing your own container is no more sensitive than writing your own SQLite file, and prompting for it would train users to click through); **`driveShared`** is prompt-gated and covers `_shared/…` only; `exportTo`/`importFrom` cross onto the real disk so they additionally require `fileAccess` and are refused headless. Three safety rules, reusing the code `app_bundle.rs`/`app_db.rs` already has rather than re-deriving it: the app id is sanitised before it becomes a directory name; **a drive path is a KEY, not an OS path** (relative, forward-slash, no `..` — normalised on the way in, because rejecting backslashes is exactly the bug that broke publishing any app with a subfolder on Windows); and every resolved absolute path is re-checked against the container root with `isPathInside` semantics. The `drive_files` index in `chatoss.db` is where the cloud-backup hook lives — `sha256` vs `backup_sha256` is the dirty-check (survives a clock change, unlike mtime), `deleted_at` is a tombstone so "user deleted it" and "never backed up" stay distinguishable, and `(backup_state, updated_at)` keeps a future queue drain cheap. **🔴 THERE ARE NO SIZE QUOTAS (owner decision, 2026-08-24).** The per-file (100 MB), per-container (2 GB) and per-directory (4096) caps were removed: Drive is the user's own disk, it costs the project nothing, so every cap could only ever refuse a write the disk would have taken. What remains are two PATH-SAFETY bounds that are not quotas (path ≤ 1024 chars, depth ≤ 32) plus the disk itself, whose ENOSPC surfaces as the real OS error; `usage()` returns `quotaBytes: null`, and `drive.rs` carries a test (`there_are_no_size_or_count_quotas`) so re-adding a "sane default" has to delete it deliberately.

- **🔴 Drive cloud backup — the USER'S bucket, not ours (shipped 2026-08-24; `src-tauri/src/drive_backup.rs`, `lib/driveBackupApi.ts`, `drive/DriveBackupSettings.tsx`, `lib/useDriveAutoBackup.ts`).** There is no ChatOSS-hosted storage and no paid tier: the user brings an S3-compatible bucket and their own keys, and bytes go straight from their machine to their storage. **One implementation, many providers** — every mainstream object store speaks S3 (AWS, Cloudflare R2, Backblaze B2, Supabase Storage, Google Cloud Storage's interoperability API, DigitalOcean Spaces, Wasabi, MinIO), so SigV4+PUT is implemented ONCE in Rust and the provider list is nothing but endpoint templates in `BACKUP_PRESETS`. **Adding a provider is a row in that array, never new backup code**, and each preset carries a one-line hint naming the console page that issues keys — that hint is what makes setup feel simple, because the user is never asked for an endpoint they'd have to look up. **The queue is `sha256` vs `backup_sha256`** — no extra table, and a write leaves `backup_sha256` NULL so it is pending by construction (the write path needed no change). Config lives in a `drive_backup` item row; the **secret access key lives in the OS keychain** (owner `com.chatoss.drive`) and is never read back into the UI — an empty secret field on a later save KEEPS the stored key. Two invariants: (1) **the db lock is never held across an upload** — `upload_all` takes no `Connection`, the caller reads the queue under `with_db`, releases, uploads, then applies outcomes under the lock again, because holding it would block every other db user for the length of a transfer; (2) **automatic backup is leader-window gated** (`isLeaderWindowAsync`), or N windows each drain the same queue and upload every file N times — the exact bug that made the old Auto app fire a daily task four times. `Test connection` WRITES a probe object rather than listing, because a read-only key passes a list and then fails the first real backup, and failures surface the provider's own parsed S3 error (`SignatureDoesNotMatch`, `NoSuchBucket`, `AccessDenied`) instead of a bare status code. Restore and two-way sync are NOT built — backup is one-way (this machine → the bucket).
- **🔴 The .aip STYLE CONTRACT: `lib/appTheme.css` (tokens) → `lib/appUi.css` (components) → the app's own CSS.** Both are injected into every app frame on BOTH load paths (`appRuntime.ts`'s srcdoc assembly and `src-tauri/src/aip.rs`'s `include_str!` for `aip://`), before the app's stylesheet and un-namespaced, so an app can override any platform selector by styling the same one. `appTheme.css` mirrors the host's own token names from `src/App.css` (change one, change both); `appUi.css` is the built-in sections' visual language (`~4,500` lines of section CSS) distilled into semantic classes a plain-HTML app can use — `.app-shell`, `.btn`/`.btn-primary`, `.list-row`, `.chat`/`.msg`/`.composer`, `.overlay`/`.modal`, `.badge`/`.chip`, and so on — every colour, radius and font coming from a token so light/dark and any future retheme are free. `appTheme.test.ts` enforces that both palettes define the same tokens and that `appUi.css` never references a token that does not exist. **🔴 The theming contract an app author MUST be told (every app in `chat-oss-aip-apps` had to be repaired for breaking it): style from the platform classes and tokens; NEVER redefine the colour tokens on `:root` (it freezes the frame in one theme while the OS switches); and NEVER use `@media (prefers-color-scheme: dark)` — the host follows the ChatOSS Light/Dark/System setting, not the OS preference, and publishes it by STAMPING `data-theme="light"`/`"dark"` on the app document's root element and re-stamping on change (`APP_THEME_SYNC_SCRIPT` in `appRuntime.ts` + the `{ __chatoss:'v1', theme }` message).** A per-theme rule of your own keys off `[data-theme='dark']`. `--accent` is near-black in light and near-white in dark, so `#fff` on an accent surface vanishes — use `var(--accent-fg)`.
- **🔴 The app frame has NO `allow-modals` — `confirm()` returns `false`, `alert()`/`prompt()` are no-ops, `print()` is blocked.** `appRuntime.ts` sets `sandbox="allow-scripts"` and nothing else. This is silent (no exception, no console warning), so `if (!confirm('Delete?')) return;` makes a delete button do nothing forever — it shipped in the Kanban .aip and killed every delete action. Any doc surface that describes destructive UI must say so, and the platform answer is an in-frame `.overlay`/`.modal` (the platform sheet forces `[hidden]{display:none!important}` precisely so toggling the attribute works, after every app that hid a modal that way shipped with its modals permanently open).
- **🔴 `supersedes` — a .aip app can REPLACE a built-in section, reversibly.** A manifest may declare `"supersedes": ["code"]`; while the app is installed AND dock-visible, `lib/appRegistry.ts`'s `resolveSupersedeState` routes that built-in's dock pill and section slot to the app. Only `SUPERSEDABLE_MODULES` (`chat`, `kanban`, `code`, `models`, `connect`, `docs`) are legal — **`apps` is deliberately excluded, because the Apps manager is the only surface that can uninstall or hide the superseding app, so allowing it could strand the user with no way back.** 🔴 Reversible by construction: uninstalling or hiding the app restores the built-in immediately, because a user must never lose a working app to a bad install; `supersedeClaimsOf` also degrades a record with an unknown id to "supersedes nothing" rather than a broken dock. It is the highest-risk line on the install screen (`supersedeDisclosureLines`, sorted above wildcard-API and data-key lines).
- **🔴 The deleted Auto app, as it affects the DOCS.** The Auto section is gone (full detail — what survives and why — in "The Auto app — DELETED" below); `AppSection` is now `chat | kanban | code | models | connect | files | apps | docs`. **No doc surface may mention it**, and `docsTruth.test.ts` check (d) enforces that with patterns matched to how the docs actually named it (a dock list, "the Auto app/section") rather than the bare word. 🔴 When scrubbing, distinguish the deleted APP from what deliberately stays: the engine's Agent-mode **`auto`** (one of its FIVE modes — `agent`/`auto`/`plan`/`ask`/`orchestrate`, and the docs must list all five), the `'auto'` theme setting, auto-approval, auto-merge, auto-resume, `AUTO_RUNNER_PROMPT`, and `src/auto/types.ts`'s trigger primitives. This is also the ONE exception to "built-in apps are PERMANENT" above — an owner decision about one broken app, not licence to remove another built-in.
- **Shared vs scoped (the OS contract, see docs/architecture.md):** **SHARED** — the Global Data Store (`lib/globalDataStore.ts` — reads are public to ALL apps by design; now exposes `subscribeGlobalData` for the bridge's `data.onChanged`), the Global Tools Store (`lib/globalToolsStore.ts` — MCP tools flow through here, into BUILT-IN engines only), the Chat API (`lib/chatApi.ts`, now with `advertiseGlobalTools`), the Terminal API, the File API (binary-capable writeFile), the model picker, web tools, theme, the SQLite store. **SCOPED** — each app's private data (`lib/scopedDataStore.ts`, domain `scoped_data`, namespaced `appId::key`), private tools, its own SQLite domains, its own localStorage UI keys. Scoped state never enters the global stores and is never readable by other apps.
- **Hidden ≠ uninstalled:** a dock-hidden app still opens from the native Apps menu (built-ins) or the Apps manager (external). Only Remove deletes an external app from the OS.
- **🔧 REMIX — the two-surface app-forking system (`lib/remix.ts` core, `lib/remixApp.ts` real deps, `src/code/useRemixWorkspace.ts` controller, `src/code/RemixParts.tsx` shared UI, `src/code/RemixPanel.tsx`, `src/code/RemixDrawer.tsx`, `src/code/remixText.ts`; shipped v1.27, reworked v1.28.1 after a review found 4 git bugs + a dozen UX gaps).** Users can remix any installed .aip app, keep pulling upstream updates, and send their changes back as a GitHub PR. GIT-FIRST by design: a remix is a real clone of the app's source repo, branched `chatoss/remix` **at the commit matching the installed version**, with the installed files imported on top, at `<app-data>/ChatOSS/Remixes/<appId>` (Application Support on macOS — NOT ~/Documents).
  - **Surfaces, one controller.** (1) Code section → third tab **Code | Create | Remix**: the right column is `RemixPanel` (picker → workspace view: state card, conflict banner, actions, **Live preview | Changes** pane, PR review sheet, delete confirm); the remix AGENT chat is the center column. (2) The **Remix button in a running .aip app's titlebar** (`AppRuntimeView`) opens `RemixDrawer` **at once** (setup progress + in-place errors), rendered by App.tsx ONLY while its app is the foreground overlay (`remixDrawerAppId === externalAppId`), below the app titlebar, pushing the app aside (`app-external-overlay--remix-open`), with an optional **live workspace preview layer** (`remix-live-layer`, CreatePreview) over the app area. (3) Apps ⋯ menus → **Remix… / Open remix…** (`handleRemixFromApps` → `CODE_VIEW_REQUEST_KEY='remix'`). All read `useRemixWorkspace` (App root): ONE operation at a time, NO git action while the remix agent has a turn running in that workspace, prompts to the agent sent only once the workspace's chat is active (the send effect waits for `activeConversation.projectRoot` to match — sending right after `newChat()` used to land in the previous chat), and the active remix FOLLOWS the remix chat's folder.
  - **The engine** is a THIRD `useChat`/`useCodeSession` bundle (`remix_chats`, `isRemix: true`). `isRemix` swaps in `REMIX_AGENT_INSTRUCTION` (never touch app.json `id`/`version`, keep scratch files out, never push/rebase/switch branches), adds `search_docs` + `preview_check`, swaps the post-turn verify to app-folder validation, broadcasts on its OWN runStatusSync section `'remix'` (never `'code'` — two engines on one section wipe each other cross-window), and **coerces Orchestrate/Launch to Agent** (`coerceRemixMode` at every mode-resolution site; the composer offers `REMIX_MODES` only; the remix engine has neither runtime). In Remix the sidebar hides Open folder / New project / Worktrees and the composer footer shows "Remixing <app>" instead of the project/branch/worktree controls; remix chats are grouped under the APP name (`projectLabel`).
  - **🔴 The four git rules (each shipped as a real bug; `remix.test.ts` + the real-git harness pin them):** (1) **Never commit/install/push conflict markers** — `readMergeState` (MERGE_HEAD + unmerged + markers in changed files) runs before pull's auto-commit, `commitRemixChanges`, Apply, and PR; a second Update click used to `git add -A && git commit` the markers and install a broken app. A resolved-but-uncommitted merge is finished with `git commit --no-edit`; Apply also scans the packaged bytes (`filesWithConflictMarkers`). (2) **Base = the installed version** (`findRemixBase`: install-snapshot/`v<version>` tag → the commit that set app.json's version → if upstream is NEWER and neither exists, the tip WITHOUT importing the older files). Importing old files over a newer HEAD recorded a revert: pull said "up to date" forever and a PR reverted the author's work. (3) **Multi-app repos**: `detectSubdir` reads every app.json and picks the one whose `id` matches; several apps with none matching → local-only remix, never a guess. (4) **Package what git tracks** (`packageRemixFiles`: the folder walk ∩ `git ls-files --cached --others --exclude-standard`, minus hidden paths and root AGENTS/MEMORY/CLAUDE.md) — the walk alone shipped a `.gitignore`d `tmp/` of agent harnesses.
  - **Dock state + update semantics:** records carry `dock` (`'remix' | 'original'`), `appliedCommit/appliedAt/appliedVersion`, `lastMergedRef`, `baseSource`. **Apply** commits pending edits first (so `appliedCommit` names exactly what's installed) and sets `dock:'remix'`; **Restore original app** reinstalls `baseCommit` through a temp `git worktree` and sets `dock:'original'`; **Delete remix** removes the folder (optionally restoring first). The titlebar Update MERGES only when `dock === 'remix'` — through the controller (`onRemixUpdate` → `updateFromUpstream`, so conflicts reach the agent and progress shows in the drawer), merging the **offered release TAG** (`refs/tags/<tag>`) when the offer came from a release, else the branch; a release equal to `lastMergedRef` is never re-offered. Legacy records get `dock` once from `inferLegacyDock` (installed after the remix was created ⇒ remix). Update notices live in a module store (`runtimeNotices`) because the install remounts the overlay (`${id}:${installedAt}` key) — there is no "quit & reopen".
  - **PR automation** (`submitRemixPr`): `gh --version` (missing ⇒ install instructions — NOT "sign in") → `gh auth status` → conflict/marker guard (vs the merge-base) → commit → `gh repo view --json viewerPermission` decides direct push vs fork (`gh repo fork` + a `chatoss-fork` remote) → push (force-with-lease retry) → `gh pr create --body-file .git/chatoss-pr-body.md`; an open PR for the branch returns its URL. 🔴 **Every git/gh call goes through `withToolPath`** (remixApp's `exec`): a Dock-launched macOS app's `exec_command` PATH is `/usr/bin:/bin:/usr/sbin:/sbin`, so Homebrew `gh` was invisible and Submit PR told signed-in users to sign in. Quoting is cmd.exe-safe (double quotes only — `ls-files -z` filtered in JS, `-q ".[0].url"`). Binary files are written with `export_data_b64` (there is no shell base64 writer).
  - **Records** live in localStorage (`chatoss.remixes.v1`, snapshot-cached — see the v1.27.0 note) + a `.git/chatoss-remix.json` mirror refreshed on every record change. They sync across windows (`singleton-changed {store:'remixes'}` + a `storage` listener → `reloadRemixRecords`), are **re-adopted at startup** (`recoverRemixRecords` scans `Remixes/*`) and on demand (a folder with no record is adopted from its mirror instead of "folder already exists"), and a failed folder probe THROWS (it used to read as "gone" and delete the record). `remixApp.removeDir` refuses anything that isn't a direct child of `Remixes/`. **🔴 Open-source requirement:** every app published in ChatOSS is MIT open source — the Store publish dialog requires an explicit checkbox, the local Publish button confirms it, the agent's Publish / Publish to Store cards state it, and `publish_app` / `publish_to_store` / the Create prompt all say it. Remixing depends on it; do not weaken these disclosures.
  - **Verify remix changes against REAL git**, not just the fake-exec unit tests: the scratch harness used for v1.28.1 (clone → conflicting upstream → second pull → apply; app behind upstream; release tags; multi-app repo; gh via the tool PATH; restore; recovery) caught all four git bugs the fakes could not. Rebuild it from `remix.test.ts`'s scenarios with local repos + `spawnSync('sh', ['-c', withToolPath(cmd)])` under `PATH=/usr/bin:/bin:/usr/sbin:/sbin`.

## 🔌 The Connect app + MCP runtime (`src/connect/`, `lib/mcp*.ts`)

The Connect app is the OS-level MCP client: users connect MCP servers once, and the tools flow to every app's agent.

- **Transports live in Rust** (`src-tauri/src/mcp.rs`) because the WKWebView can neither bypass CORS nor spawn processes: `mcp_http_request` proxies one Streamable-HTTP JSON-RPC POST (returns status/content-type/body + the `Mcp-Session-Id` header); `mcp_stdio_start/request/notify/stop` manage local child-process servers (line-delimited JSON-RPC; a reader thread files responses by JSON-RPC id; `augmented_path()` appends Homebrew/nvm dirs because GUI apps launch with a minimal PATH). `mcp::shutdown_all()` runs in the quit flush so stdio servers never orphan.
- **The protocol layer** (`lib/mcp.ts`) keeps the MCP surface deliberately tiny — `initialize` → `notifications/initialized` → `tools/list` → `tools/call` — and parses both plain-JSON and SSE-framed HTTP responses. Tool results are clipped to ~12k chars (same rationale as webTools). Connections (with their tokens) persist in **Application Support via `write_safe_data` (`mcp-connections.json`)**, NOT localStorage.
- **The runtime singleton** (`lib/mcpRuntime.ts`, the useUpdateCheck module-state pattern) owns live sessions and is the ONE source of truth: `initMcpRuntime()` runs once from App.tsx; the Connect UI and the Connect agent both mutate through add/remove/setEnabled/reconnect here. It exposes `mcpToolDefinitions()` (namespaced `mcp_<slug>_<tool>`, 64-char-safe, `required ⊆ properties` enforced — the Gemini schema invariant), `isMcpToolName()` + `executeMcpToolCall()` for dispatch, and `useMcpServers()`/`useMcpTools()` React subscriptions.
- **🔴 Cross-window: connections ride the `singleton-changed` bus as store `'mcp'`.** Every mutation persists (`write_safe_data` → `mcp-connections.json`) and then broadcasts; every OTHER window re-reads the file and reconciles its OWN runtime (`syncMcpFromDisk`: adopt + connect new servers, drop removed ones, honor enable/disable/transport changes), so the Connect page and the gauge's Manage-tools toggles update live with no relaunch. Never write `mcp-connections.json` outside `lib/mcpRuntime.ts` — that bypasses both the broadcast and the reconcile. Pin: `src/lib/mcpCrossWindowSync.test.ts`.
- **🔴 Every engine advertises + dispatches MCP tools — a new engine must too.** The pattern (in `App.tsx` chat, `useKanbanChat`, `useModelsChat`, `useConnectChat`; `useChat` in **Agent mode only**, with a read-only hard-block mirroring the mutating-tools backstop — MCP tools mutate external systems): spread `mcpToolDefinitions()` into the turn's tools (read fresh at turn start), add an `else if (isMcpToolName(toolName))` dispatch branch, and add `useMcpTools()` to the tokenUsage memo so the gauge reprices when servers connect/drop.
- **📊 The gauge's Tools section** (`ContextGauge.tsx` + `App.css` ctxpop-* styles): the Code pane's context popover opens with a TOOLS section — the overall "Tool definitions" and "Tool results" estimates (the same two categories the breakdown prices; they're omitted from the main list below to avoid duplication) and a **"Manage tools"** button. The button drills into the **Tool providers** view: a search bar, one row per connected MCP server (status dot, name, tool count, toggle on the right — the +/@ board-picker pattern), and a small note that turning a provider off removes its tool definitions from every request. The toggles call `setMcpEnabled()` — the SAME flag the Connect app writes (one source of truth, persisted in `mcp-connections.json`, live reprice via the `useMcpServers` subscription).
- **The Connect agent** (`useConnectChat.ts` + `lib/connectTools.ts`) is a Models-engine clone with an **async executor** (connects are network calls). Its hard limit, stated in the prompts: **the agent cannot enter credentials** — token-authenticated connects happen in the page's own sheet (`ConnectSection.tsx`), never through chat; the agent may add tokenless custom servers (`add_custom_server`, which uses `discardOnError` so failed handshakes don't persist).
- **Featured connectors** (`lib/connectCatalog.ts`): GitHub/Stripe/Vercel/Supabase/Resend/Gmail/Expo are hosted HTTP endpoints with Bearer tokens (Gmail is Google's OFFICIAL remote Gmail MCP server, developer preview — the credential is a short-lived OAuth 2.0 access token, so a stale connection is expected to error until the user re-connects with a fresh one; Expo is Expo's OFFICIAL remote MCP server at https://mcp.expo.dev/mcp — the docs present OAuth, but a Bearer Expo access token from expo.dev/settings/access-tokens works headlessly, which is the credential the card asks for). Every connect is verified live (initialize + tools/list) — a bad token surfaces the server's own error, never a fake success.

## ⚡ The Auto app — DELETED (2026-08-21)

The Auto app (automations the Code agent ran unattended: `src/auto/AutoSection.tsx`,
`AutoChatPane.tsx`, `useAutoChat.ts`, `useAutomations.ts`, `lib/autoTools.ts`) was **removed**. It broke
ChatOSS on a second Mac, the cause was never found, and the owner pulled it rather than ship a bad app.
It may be rebuilt later.

**🔴 What survives, and why it must not be "cleaned up" further:**
- **`src/auto/types.ts`** — the pure schedule-trigger primitives (`AutoTrigger`, `describeTrigger`,
  `computeNextRunAt`, `scheduleOccurrenceKey`, `triggerIntervalMs`). The `background` capability's
  scheduler (`lib/useBackgroundTasks.ts`) + the manifest validator (`lib/appManifest.ts`) + the consent
  and Activity surfaces (`lib/capabilities.ts`, `apps/AppsSection.tsx`) import them by name. Renaming
  them `Schedule*` and moving the module under `src/lib/` is a mechanical follow-up, not urgent.
- **`src/auto/scheduleDedupe.test.ts`** — real coverage of a shipped invariant (one scheduled occurrence
  fires once across N windows), now exercised through the background-task scheduler. Deleting it with
  the app would have dropped live coverage.
- **The USER'S DATA.** Nothing was dropped: SQLite domains `automations` + `auto_chats`
  (`DOMAIN_AUTOMATIONS` / `DOMAIN_AUTO_CHATS` in `lib/db.ts`), their export mapping to
  `automations.json` / `auto-chats.json`, the `chatoss.auto.*` localStorage keys and the
  `chatoss.webSearch.auto.v1` pref all remain **intact and inert** — nothing reads them any more. A
  rebuilt Auto app can pick the same data back up. **Do NOT add a migration that erases them.**

**The scheduler is gone, not orphaned.** `useAutomations`' `setInterval(checkDue, 30_000)` + its
`focus` listener + its 4s startup pass died with the file, and its only mount (`App.tsx`) is gone. The
only remaining scheduler in the app is `lib/useBackgroundTasks.ts` (the `background` capability),
mounted exactly once in `App.tsx` — keep it that way.

**Still wired to Auto elsewhere (deliberately left alone):** `useChat.startAutomationRun` is NOT
Auto-specific — it is the primitive the **orchestrator** spawns sub-agents with, and Code's **Auto
MODE** (`CodeMode = 'auto'`) is an unrelated feature that stays. Don't delete either while "removing
Auto".

## 🧪 The Conformance app — DELETED (2026-09-10)

`com.example-user.conformance` v2.0.0 — "The platform's capability matrix": a `.aip` harness that exercised
every `window.chatoss` namespace with a real round-trip call and asserted the result shape (capabilities:
chatApi, fileAccess, fileDrop, terminal, webSearch, webview, notifications, clipboardRead/Write, hostHttp,
globalShortcut, openExternal, background, documents, boards, sqlite, appInstall, preview, proposeTask,
secrets, mcp). Installed 2026-08-24. Removed by the owner on 2026-09-10 after it turned out to be keeping
the Mac awake. **The source survives OUTSIDE this repo** at
`~/Documents/chat-oss-projects/chat-oss-aip-apps/conformance/` (`app.json` + `conformance.js` + tests +
`demo-sub-app`) — it is not part of the ChatOSS codebase; never ship, import, or "clean up" that folder
from inside a ChatOSS task.

**Why it was removed — the `ping-tick` sleep pin.** Its `background` task `ping-tick` ("A no-op interval
task used to verify the background.onTask surface mounts headless and runs", `interval: 5 minutes`) hung on
EVERY run until the scheduler force-stopped it at 60s: 344 recorded runs (kv ledger `bg_ran::…::t5961507 →
t5963524`, 2026-09-03 → 2026-09-10, spanning only app-open time), zero successes, every one "Timed out
after 60s (force-stopped)". Because `useBackgroundTasks` reports `app-background` work while a task is
queued/running, the leader window re-held "ChatOSS is running agents" every ~5 min — 60s of hung run plus
the 60s settle linger, leaving a ~3-min gap too short for macOS's idle-sleep threshold. Net effect:
**while ChatOSS was open, the machine could effectively never idle-sleep, and the battery drained while
unplugged.** The tell the owner noticed: the toggle read "Awake" in the scheduler's (leader) window while
other windows read "Auto — sleep allowed" — per-window reason reporting is BY DESIGN (each webview reports
its own reasons; the OS assertion is process-global), so a one-window-only hold is the signature of a
scheduler-sourced pin, not a sync bug. Removal verified live: last ledger run 11:21:02 AM, app removed
~11:25 AM, the ~11:26 occurrence never fired, no ledger keys or `debug_errors` rows since.

**A real bug it exposed (still open):** each force-stop left an `unhandledrejection` in `debug_errors`
~60s after the occurrence — `undefined is not an object (evaluating 'listeners[eventId].handlerId')` —
the force-stop destroyed the task's event listeners mid-dispatch. ANY future force-stopped background
task reproduces this; cancelling a task's in-flight events cleanly is a real `appRuntime` fix worth
making.

**What survives in the user's data (all inert — do NOT mass-delete or "clean up"):** the 344 kv ledger
keys `bg_ran::com.example-user.conformance::*`, grant/secret rows in `items` (`app_grants`,
`app_secrets`, `global_data|conformance.public`), `app-dbs/com.example-user.conformance/` (its scoped
dataStore), and an empty `app-bundles/com.example-user.conformance/` directory. 🔴 If the app is ever
reinstalled from `chat-oss-aip-apps/conformance`, fix or disable `ping-tick` FIRST — a scheduled task that
always times out re-creates the sleep pin exactly as before.

## 🧠 The Kanban AI agent — how it actually works (and how it was made to work)

This is the most subtle part of the app. It was rebuilt to behave like a real coding agent (e.g. **Codex CLI**) after studying that project. The core lessons — keep them in mind when touching the agent:

### The agent loop (`useKanbanChat.ts`)
`streamAssistantReply()` is a **Codex-style turn loop**: stream a model reply → if a tool-capable model emits `tool_calls`, execute them against the board, append each result as a `tool` message, and **re-stream** with the longer history → repeat until the model answers with no tool calls. Capped at `MAX_TOOL_ROUNDS = 8`. A "turn" = one user message + all the inference/tool rounds it triggers. Requests are **stateless** (full history re-sent each round), trimmed to the model's context window by `fitToContext`.

### Three principles that made it reliable
1. **A complete, orthogonal toolset.** The #1 failure mode of a local-LLM agent is a **missing capability**: with no tool for an action, the model either errors or **confabulates success** ("Moved the Done column" when it couldn't). The fix is to ensure there's a real tool for every action the user can ask for. (This is why "move a column" and "check a card off" became real tools — the store could already do it, but the agent had no verb.)
2. **Truthful, tool-grounded reporting.** Tool results are the ground truth. The system prompt (`TRUTHFUL_REPORTING_HINT` in `useKanbanChat.ts`) tells the model to report only what a tool result confirms and to **decline unsupported asks** rather than pretend. The visible `⚙ tool — result` transcript lines and the live `plan` checklist are the user's proof. A prompt hint **alone does not stop confabulation** — the two mechanisms below (faithful replay + self-verification) are what actually keep it honest.
3. **Robust streaming.** Local models can stream for minutes; connections drop. `streamChat` throws `StreamInterruptedError` distinguishing a **pre-stream** failure (Ollama unreachable — suggest `ollama serve`) from a **mid-stream** drop (WKWebView reports this as `TypeError: Load failed`; Ollama is up, retry it). The loop retries mid-stream drops with backoff and keeps the partial reply. `keep_alive: '30m'` stops a big model unloading mid-turn.

### 🔴 Never replay display annotations as model history (the confabulation bug)
This caused the agent to "say it created tickets it didn't create" ~40% of the time. **Symptom:** the transcript shows clean `⚙ add_card — Added …` lines but the board doesn't reflect them; wording may differ from the executor's real result strings (`Added card … to column …` vs the executor's `Added task … to …`). **Root cause:** the assistant message's `content` interleaves the model's prose with the engine's display-only `⚙ tool — result` annotation lines. Replaying that `content` verbatim as history on the next turn showed the model its own annotations — and a tool-capable model **imitates the format**, emitting fake `⚙ …` *text* instead of real `tool_calls`. The board snapshot (always re-attached) then contradicts the claim.

**Invariant (don't regress this):** what the model sees as its own past output must be the *real* tool exchange, never the display annotations.
- Each assistant turn that called tools records its real exchange — the actual `tool_calls`, the `tool` results, and its closing prose — as `ChatMessage.replayTurns` (`lib/history.ts`). The next turn replays *that*, not the annotated `content`.
- `buildHistoryTurns()` (used by **both** engines — Kanban `useKanbanChat.ts` and Chat `App.tsx`, in tandem) expands `replayTurns` verbatim and, as a fallback for turns without it (saved before this existed, or cut short), **strips `⚙` lines** from assistant `content` so old transcripts can't reseed the imitation.
- So `content` stays display-only (the user's `⚙` proof) and is decoupled from what's replayed. If you add a new transcript annotation, keep it out of replay the same way.

### 🔴 A new streaming round needs its OWN leading separator (don't regress this)
All three engines build display `content` (`acc`) the same way: `acc += `${acc ? '\n\n' : ''}⚙ …`` when a tool-result annotation is appended — so annotations are always correctly separated from whatever came before. But the very next round's streamed prose was appended with a bare `acc += chunk.content` and **no separator at all**, so it landed glued directly onto the end of the prior round's `⚙ tool — result` line with not even a space (e.g. `"— exit 1AWS credentials aren't configured…"`) — markdown then rendered it as one run-on paragraph instead of a new line. Same bug, same root cause, independently affected the `thinking` accumulator across rounds (a finished round's trace ran straight into the next round's `The user wants…` with no break). **Fix (all three of `App.tsx` / `useKanbanChat.ts` / `useChat.ts`, both accumulators):** gate the separator on "is this the first chunk of a fresh round" — `acc += `${!roundContent && acc ? '\n\n' : ''}${chunk.content}`` (content; `roundContent` already existed per-round) and `thinking += `${thinking === thinkingAtRoundStart && thinking ? '\n\n' : ''}${chunk.thinking}`` (thinking; compared against the round-start snapshot since there's no separate per-round accumulator for it). If you add a third accumulator that spans tool-call rounds, it needs the same guard. **In Code that guard is no longer hand-typed:** `src/code/turn/accumulator.ts` owns `appendBlock` (the separator rule) and `gearLine` (the `⚙` format), the turn loop exposes them as `note()`/`gear()`, and `accumulator.test.ts` locks the run-on case above. Kanban and Chat still inline theirs — if you touch either, reach for these.

### Self-verification (the "actually do what it claimed" safety net)
A bounded reconciliation pass folded into the loop (`useKanbanChat.ts`, Kanban only — the Chat engine has no board mutations). When a turn ends and confabulation is **suspected** — the model emitted a `⚙` in its *own* text (`sawGear`; the glyph never appears in genuine prose) **or** it claimed a board action (`makesBoardClaims`) while nothing was actually `mutated` — the loop injects a `system` turn with the board's **real** post-change state (`get_board` off the executor snapshot) and a directive to call tools for anything missing, then re-streams. Runs **at most once** per turn (`verified` flag, still under `MAX_TOOL_ROUNDS`). Genuine tool turns (mutated, no `⚙`) skip it, so the common path stays single-pass. The injected `system` turn is dropped from `replayTurns` (transient).

### The tools (`lib/kanbanTools.ts`)
- `kanbanToolDefinitions` — the JSON-schema tool list advertised to the model.
- `createKanbanToolExecutor(kanban, initialBoardId)` returns `{ execute(call), planBoard(call), createdBoardIds }`.
- **Addressing is by NAME, never id.** The model only ever sees the board as Markdown (`serializeBoard` in `useKanbanStore.ts`) — names, never ids. The executor resolves names→ids (`resolveColumn`/`resolveCard`, case-insensitive, substring fallback, **helpful error strings on miss/ambiguity** that the model reads and retries against). Cards are numbered per-column in the snapshot so the model can target a card by position when titles collide.
- **The executor works on a deep-cloned snapshot** of `kanban.boards` and mirrors every edit onto it, so a multi-step turn (e.g. add column → add card → move card) stays self-consistent before React re-renders. Real mutations go through the store (functional `setState`, always latest).
- Current tools: project CRUD (`create_project`, `open_project`, `list_projects`, `rename_project`, `delete_project`), column CRUD + `move_column`, card CRUD + `move_card` + `set_card_status`, **labels** (`create_label`, `rename_label`, `delete_label`, `add_label_option`, `edit_label_option`, `delete_label_option`, plus `set_card_label`/`clear_card_label` for a card's chosen option), **subtasks** (`add_subtask`, `rename_subtask`, `set_subtask_status`, `delete_subtask`), **comments** (`add_comment`, `edit_comment`, `delete_comment` — a comment is addressed by its 1-based number in the snapshot), `get_board` (read-back to verify), and `plan_board` (one-shot multi-step builder, applied as a live checklist; **upserts** — it updates existing cards' descriptions rather than erroring "nothing new").
- **`get_board` on a large board never raw-cuts.** Every engine caps tool results at `MAX_TOOL_RESULT_CHARS` (12k, `lib/context.ts`), and a board bigger than that used to be sliced mid-column with a marker that said "use a narrower range" — but there was no narrower range, so the model never saw the rest of the board. Now the executor returns the full serialization when it fits, and a **compact form** (`serializeBoardCompact` in `useKanbanStore.ts`) when it doesn't: every column and every card title survives (the structure the agent addresses by name), per-card detail (descriptions, subtask/comment/attachment items) is elided to counts, and a hint right under the header tells the model to call `get_board` with the new **`column`** argument — which returns ONE column with full detail (`serializeColumnDetail`, same format as `serializeBoard`). The hint sits at the top so it survives even a further raw cut.

### Card labels & subtasks (data model — added after the original build)
- **Subtasks** (`KanbanCard.subtasks?: {id,title,completed}[]`) — a per-card checklist. The board card shows a "done/total" progress count; the task editor (`CardEditor.tsx`) has full CRUD + drag-reorder.
- **Comments** (`KanbanCard.comments?: {id,text,author:'user'|'agent',createdAt,updatedAt}[]`) — an Asana-style note thread. Unlike subtasks/labels, comments are **live** (posted/edited/deleted immediately via store methods + `commentActions`, NOT held in the editor draft) — a thread is a log, not a savable field, so they survive Cancel. Editor shows them only in edit mode (a task must exist first); the board card shows a comment count. Agent comments are authored `'agent'` and render in blue ("Kanban agent" vs "You").
- **Labels** are Asana-style dropdown custom fields. A label is **board-level** (`KanbanBoard.labels?: {id,name,options:{id,name,color}[]}`) — a name plus colored options. A card **attaches** a label by choosing ONE option (`KanbanCard.labels?: {labelId,optionId}[]`; clearing removes the entry). Chips render the option color as background with `readableTextOn()` contrast text (legible in both themes); `lib/kanbanColors.ts` owns the palette + the color-name resolver the agent uses.
- **Editing model:** card-level fields (title, description, subtasks, label *selections*) are a **draft** in `CardEditor`, committed via `addCard`/`updateCard` on Save. Board-level label *definitions* are edited **live** through `labelActions` (they're shared across cards, like a project field). Deleting a label/option sweeps it off every card (store does this; the tool executor mirrors it on its snapshot).
- `serializeBoard()` shows a "## Label definitions" legend, each card's chosen labels as `[Label: Option]`, and an indented `Subtasks (n/m): …` line — all by name, so the agent addresses them by name like everything else.

### Adding a new agent tool (common task — follow this pattern)
1. Add a `ToolDefinition` to `kanbanToolDefinitions` (`lib/kanbanTools.ts`). Keep schemas small and hard to misuse — small local models do best with few, clearly-described tools and keyword enums over raw indices.
2. Add a `case '<tool_name>':` in the executor's `execute` switch. Resolve names via `requireBoard`/`resolveColumn`/`resolveCard`; call the matching `useKanbanStore` method; **mirror the change on the snapshot**; return a short result string (prefix errors with `Error:` so the model and the plan-checklist treat them as failures).
3. If the store can't do it yet, add the mutation to `useKanbanStore.ts` first.
4. Mention the new verb in `BOARD_TOOLS_HINT` (`useKanbanChat.ts`) so the model knows to use it.
5. The token gauge stays accurate automatically because `buildSystemContent` feeds both the request and the `tokenUsage` memo.

### 🔴 No ghost tools — every surface that advertises a tool must handle it (the "unknown tool create_card" bug)
The platform has THREE board-tool surfaces, and they drifted apart: the built-in Code/Create engine (`lib/kanbanTools.ts`) used `add_card`/`add_column`, while the Agent Engine service (`lib/engineService/serviceTools.js`) and the .aip apps (`chat-oss-aip-apps/*/tools.js`) used `create_card`/`create_column`. A Create agent called `create_card` and the built-in executor fell through to `Error: unknown tool create_card` — a GHOST TOOL: a name that exists in one surface's schema but not in the executor that runs the call. The fix added the aliases to both surfaces (`create_card`/`create_column` in kanbanTools.ts; `add_card`/`add_column` in serviceTools.js + its `WRITE_TOOL_NAMES`), and `kanbanTools.test.ts` now locks the class: **every name in `kanbanToolDefinitions` must have a matching executor case** (a schema name without one fails the ghost-tool test). When you add a tool or capability to ChatOSS, do ALL of these in the SAME change:
1. The tool's schema AND its handler in EVERY surface that advertises it (built-in `kanbanTools.ts`, the engine service `serviceTools.js` + `engine.js` WRITE_TOOL_NAMES, and the .aip apps' `tools.js`). A name in one surface's schema but not in the executor that runs the call is a ghost tool and fails with "unknown tool".
2. `AGENTS.md` — document the new capability here.
3. `src/code/projectContext.ts` — update the Create agent's system guidance (the `CREATE_AGENT_INSTRUCTION` / `AIP_PLATFORM_HINT` blocks that build the Create agent's system prompt) so the Create agent KNOWS the capability exists and how to use it. A capability added without its guidance is invisible to the Create agent — this is the "you built something into ChatOSS but the Create app doesn't know about it" failure mode.
4. A regression test that carries the exact failing input (the ghost-tool test pattern above).

### 🔴 Never time-cap reasoning — an agent thinks and runs tools for as long as it needs
There used to be an "overthinking guard" (`lib/overthinking.ts` + a **Stop runaway thinking** toggle in
Settings → Agents) that aborted a turn when the reasoning phase hit a stall (35s), a length (32k chars),
or a wall-clock cap (120s; 90s with tools), then retried once at low effort and otherwise gave up. It was
**deleted in v1.11.1** because those caps are indistinguishable from legitimate work: a real coding turn
reasons for minutes between tool calls, and the guard kept killing long Code sessions mid-task for no
user-visible reason. **Do not re-add a reasoning time/length/stall cap in any engine.** The only limits on
a turn are the ones that bound *request size* or catch *provably* degenerate output:
- `fitToContext()` — bounds what each round sends (see "The context architecture").
- `lib/outputGuard.ts` (`guardRunawayOutput`) — aborts a cloud stream that is provably repeating (phrase
  loop / prior-answer restatement). This is a CONTENT check, not a clock, and it stays.
- **The user's Stop button** — the only thing that ends a long-but-healthy turn.

The `notice` field on `ChatMessage` (rendered as `.msg-notice`) survived the deletion — it still carries
the runaway-output recovery notice and the plan-tier concurrency note.

---

## 👨‍💻 The Code section (`src/code/`)

A third section: an agentic coding GUI over a **project folder** the user opens. The shell
(`CodeSection.tsx`) is **chat-first** (it reads like the Chat page, not Kanban):
**[ sidebar: projects → their chats | agent chat (the big center pane) | right drawer | balance ]**.
The **right drawer is COLLAPSIBLE and defaults CLOSED** (its grid column goes to 0 width;
`chatoss.code.rightPanelOpen.v1` / `…rightPanelWidth.v1`), so chat dominates; opening a file (a user
click in the tree, or an agent edit) auto-reveals it (never auto-closes). The drawer holds a
**file-tree column** (`FileTree`, moved here from the sidebar) beside the work area (`WorkArea.tsx`),
which tabs between a Monaco **Editor**, a **Diff** (`DiffView.tsx`, baseline vs current buffer), and a
**real terminal** (`Terminal.tsx`). The left sidebar (`CodeSidebar.tsx`) groups conversations under
their project (`projectRoot`) in expandable sections (collapse state in
`chatoss.code.collapsedProjects.v1`).

- **🔴 The Code layout: sidebar IN FLOW, chat centered over the dock, one icon per view.** Owner's
  rules (2026-10): the project sidebar must never float over the chat, and the chat must stay centered
  over the bottom dock even with the right side closed. So the shell is a 4-column grid
  (`sidebar | chat | drawer | balance`) driven by `code/codeLayout.ts` (pure, unit-tested by
  `codeToolbar.test.ts`): the sidebar gets a real `--code-sidebar-w` track, and while the drawer is
  CLOSED an empty `--code-balance-w` track of the SAME width sits on the right, making the chat column
  symmetric about the window center. Opening the drawer zeroes the balance and the drawer takes that
  side. Both tracks shrink together at narrow widths (`sidebarWidthFor`) so the chat keeps its
  `--code-chat-min` (440px) floor and the centering stays exact.
- **The top-right corner is a Claude-desktop-style toolbar** (`CodeToolbar.tsx`), not a single
  editor-panel toggle: one icon per right-side view — Terminal (⌘J), Changes (⇧⌘D), Files (⇧⌘F),
  Kanban — rendered in `.code-window-controls-right` beside "+ New task". Clicking an icon opens its
  view; clicking the icon of the view already showing CLOSES the panel (`togglePanel`). The shortcuts
  are registered in the CAPTURE phase and as native accelerators ("View → Toggle Changes/Files") —
  see the ⌘J gotcha in the Conventions section: the drawer focuses the terminal, and xterm cancels
  keydowns it does not act on, which is why a bubble-phase listener could open the panel but never
  close it.

- **🔴 The IDE view (`v1.32.0+`) — the same pieces, re-latticed editor-first (`src/code/ideModel.ts`,
  `IdeEditor.tsx`, `ChangesView.tsx`, `ide.css`).** An **Agent | IDE** segmented toggle sits in the
  title bar right of the sidebar toggle (owner's placement); the choice is `code.layoutMode`
  (`chatoss.code.layoutMode.v1`, Agent by default) and applies to the plain Code view ONLY —
  Create, Remix, Launch, the Worktrees page and the fullscreen drawer keep their own layouts. The
  owner's Agent-view rules (sidebar in flow, chat centered over the dock) are **suspended in the IDE
  view**, where the grid is `[ sidebar: Explorer | editor tabs | chat ]` with the
  terminal docked below on ⌘J (`code-shell--ide`, `ideColumnLayoutFor` / `clampIdeChatW` in
  `ideModel.ts`). Components are **re-parented, never duplicated**: the sidebar is `CodeSidebar` with
  `ide` (NO chat/projects list — the Explorer section owns the column, with the project switcher in its
  header), the chat is the same always-mounted `CodeChatPane` in grid column 3, and the terminal is the
  SAME live xterm (`code.attachTerminal` re-parents it; the drawer's `WorkArea` is simply not mounted in
  IDE mode).
  - **🔴 Three "look here" signals, never conflated** (the Agent view's single `dirty` flag used to
    cover two of them): **(1) git decorations** M/A/D/U/? from `git_status` (what VS Code shows; clears on
    commit); **(2) agent-unviewed dot** — the agent edited the file and the user hasn't opened it since
    (`code.unviewed`, persisted per root in `chatoss.code.unviewed.v1`; clears on view, or once git no
    longer lists the file — `pruneUnviewed`, which is a NO-OP outside a repo because an empty status
    for a plain folder must not read as "everything committed"); **(3) unsaved buffer** — `content !==
    disk` on the tab (`EditorTab.unsaved`); the only one that can lose work, so it gates close-confirm
    and auto-save. `openFile.dirty` KEEPS its historic meaning ("differs from when opened/saved by hand",
    so an agent edit reads as a pending change) because the Agent view's Diff tab and Changes dot are
    built on it — the IDE uses `unsaved` instead.
  - **Tabs, not one file**: `code.openTabs` / `activeTabPath` (`EditorTab`), stashed per working root
    (switching between two worktrees' chats restores each root's tab set). `openFile` is DERIVED from the
    active tab, so every Agent-view caller (`presentFile`, `saveFile`, `revertFile`, `reloadOpenFile`,
    the drawer's FileTree) kept working unchanged. `diskChanged(tab, onDisk)` is the ONE rule for an
    external edit: clean buffer ⇒ adopt it (baseline stays so Changes still diffs against it); dirty
    buffer ⇒ keep the user's text and set `changedOnDisk` (the banner: Keep mine / Use disk / Compare).
    Never clobber a typed buffer.
  - **🔴 The editor column belongs to ONE chat (v1.32.14)** — the multi-chat leak. ONE engine runs
    EVERY code chat (the one on screen, every background chat, every sub-agent of both) over ONE
    session, so `reflectEdits` fires for all of them. `useChat` therefore answers *whose editor is
    this* with `ideModel.agentEditOwnsEditor({ chatId, orchestratorId }, activeIdRef.current)` — the
    chat ON SCREEN owns the column, plus the sub-agents IT spawned (watching an orchestrated run
    change files is the point of the strip); a sub-agent of a DIFFERENT chat does not — and passes it
    down as `noteAgentEdits(fresh, { shown })` / `noteAgentChanges(edits, { request, shown })`. A
    `shown: false` batch is a BACKGROUND chat's edit: it changed the file on disk and must touch
    nothing else — **no tab, no Follow, no unviewed dot, no "agent edited N files" toast** (it returns
    at the TOP of both entry points, before any state). Read `activeIdRef.current`, never the turn
    closure (`streamAssistantReply` is memoized on mount-stable callbacks — AGENTS.md defect class
    #1). Un-gated, a background run opened its files as tabs in the strip the user was reading and
    pulled the editor away mid-edit. Pinned by `ideEditorOwnership.test.ts`.
  - **The agent-edit entry point is `code.noteAgentEdits(edits, context?)`**, called from `useChat`'s
    `reflectEdits` after each mutating file tool (deduped per turn via `seenEdits`): it marks unviewed
    and, **in IDE view ONLY**, opens a tab per edited file (content from `FileChange.after`, no second
    disk read) and — while **Follow** is on — brings the newest to the front. 🔴 Agent view opens NO
    tabs: `agentEditsOpenTabs('agent') === false` short-circuits before the tab loop, because a tab
    there would also trip the drawer-reveal effect and pop the editor open on every agent edit. Agent
    view keeps exactly its old behaviour (reflectEdits reloads the file already open). Follow is
    `'on' | 'paused' | 'off'` (the user's off persists in `chatoss.code.follow.v1`): a manual tab
    click during a run pauses it (`noteManualTabClick`, the session reads the run state via
    `noteRunState` from CodeSection), the run's end re-arms it, and only the eye icon turns it off.
  - **Git plumbing**: `git_status` (Rust, `git status --porcelain=v1 -z --untracked-files=all`, parser
    `parse_porcelain_z` unit-tested incl. the rename second-record shape) returns `{ isRepo, entries }`;
    `git_file_head(root, path)` is the "original" side of a Changes diff (None ⇒ empty baseline). Both
    go through the existing `run_git` / `git_blocking` / `git_op_root` helpers (bounded, off the async
    runtime, CREATE_NO_WINDOW-safe). CodeSection owns ONE debounced poller (`refreshGitStatus`, 5s
    interval while the IDE is showing + nudges on `chatoss:git-refresh`, `chatoss:files-changed`,
    focus and `code.agentEditSeq`); the Explorer, the tab strip and the Changes view all read that
    snapshot through `ideModel.decorationsFor`. Paths are joined with `` `${root}/${rel}` `` on the
    JS side only for display keys — git's relative paths are already forward-slashed.
  - **Shortcuts in the IDE** go through the same `togglePanel` / `shortcutOnce` path: ⌘J toggles the
    bottom terminal (and focuses it), ⇧⌘D toggles the Changes view in the editor column, ⇧⌘F toggles
    the Explorer sidebar. **Every corner icon is a true toggle** driven by ONE explicit state owned by
    CodeSection (`ideView: 'changes' | 'plan' | 'kanban' | null`, plus `ideTerminalOpen` and
    `sidebarCollapsed`), which is why the outlined-plus icon can now close Changes and Kanban does
    something in the IDE. The drawer auto-reveal effects (file open, new plan) are gated off with
    `ideMode` — there is no drawer to reveal — and the file-open effect only fires for a NEW
    `filePresentedSeq`, so switching IDE → Agent cannot pop the drawer open.
  - **The IDE sidebar is an activity bar + ONE panel** (v1.32.2; Search in v1.32.7; Source
    Control in v1.32.8). The 42px activity bar switches Explorer / Search / Source Control;
    the chat lists (Pinned / Projects) are not rendered at all in IDE view — `showChatLists =
    !ide || searchOpen` in `CodeSidebar`. Do NOT "hide" them with the `hidden` attribute or a
    modifier class: an author `display` rule on `.code-projects` outranks the UA `[hidden]` rule,
    so "hidden" renders anyway (this shipped as a bug twice — same class of bug as the Explorer's
    non-scrolling `overflow: hidden`). Don't render it. Project switching lives in the title-bar
    `IdeProjectSelector` beside Agent | IDE. Search stays mounted while another panel is showing
    (its query/results survive an activity switch). Source Control reads the SAME `git_status`
    snapshot as the Explorer/Changes and follows VS Code's shape: a compact commit composer with
    Cmd/Ctrl+Enter and a staged/all split action; collapsible Merge Conflicts / Staged Changes /
    Changes groups (untracked files live inside Changes with U); hover Open / Discard / Stage or
    Unstage actions; and a real recent-commit Graph with deduplicated branch decorations. Discard
    asks for confirmation and restores the worktree FROM THE INDEX, preserving staged content.
    Its Rust commands (`git_stage`, `git_unstage`, `git_discard`, `git_graph`, `git_commit`,
    `git_resolve_conflict`) use literal pathspecs, `confine_to_root`, bounded blocking workers,
    and real-repository tests.
  - **The chat column carries the conversations** (v1.32.3, `IdeChatList.tsx`, `src/code/ide.css`):
    since the sidebar no longer lists chats, a strip ABOVE the transcript lists the OPEN project's
    conversations — a search box (title + transcript text; unloaded SQLite stubs are title-only), then
    a **five-row window** (`IDE_CHAT_LIST_ROWS = 5`, `--code-ide-chat-rows`) that scrolls for the rest.
    Rows reuse the shared `ConversationStatusDot` (bouncing → running, amber → awaiting your reply,
    green → finished unread, faint → idle) and the SAME status order the Agent sidebar uses. The
    active row is scrolled into view; order is the sidebar's, never re-sorted mid-turn.
    The chat column gets `padding-top: 36px` in IDE view (`.code-chat-pane-wrapper--ide`): the corner
    cluster floats at y 5–31, and without the inset the search row sat underneath it and the
    transcript's first line was clipped. Its Conversations header is the SAME 38px row as the editor
    tab strip: both start at y=36 and end at y=74. The Explorer right separator and chat left separator
    are pseudo-elements beginning at y=36, never full-height borders through the shared title band. The
    narrow Explorer overlay selector includes BOTH `.code-shell--ide` and `.code-shell--ide-sidebar-overlay`
    so the content sidebar's later `position: relative` cannot override its `position: absolute`.
  - **The middle column is FILES only** (owner's rule): Changes and Kanban are toggled from the
    top-right corner cluster like the Agent view and are NOT duplicated in the editor strip. Only
    Follow and the agent's Plan remain strip buttons. In IDE view the corner cluster also drops the
    Files icon (the Explorer is always on screen there) — `CodeToolbar` returns null for it when
    `ideMode`, so `⇧⌘F` and the title-bar toggle are the only sidebar controls. Quick Open and the
    adaptive Minimap are editor-display controls, not alternate file views; Follow and Plan remain too.
  - **🔴 v1.32.4: tabs have a REAL title-bar row above them.** `IdeEditor` renders
    `.code-ide-titlebar-band` (36px, drag region), then the 38px tab strip, then the body. Never go back
    to horizontal `padding-left` as an overlap fix: closing the Explorer puts the editor at x=0 and any
    change to the floating controls breaks a guessed width. The harness measures expanded AND collapsed
    vertical clearance (controls end y=35; tabs start y=36).
  - **🔴 One allocator owns IDE column width** (`ideColumnLayoutFor`): Explorer 300px, editor allocation
    400px, chat 360–preferred width. Below 1060px an OPEN Explorer becomes a 300px overlay instead of
    being crushed; selecting a file dismisses that overlay. At the 720px window minimum editor and chat
    each retain 360px. A pointer drag is clamped through the same function; do not shrink the Explorer
    first and then clamp chat against the resulting zero.
  - **IDE chat has no floating work cards** (v1.32.4): BackgroundTasksBar, OrchestratorBar and
    proposed-task chips are NOT MOUNTED when `ideMode` (Agent/Create behavior is unchanged). Inline
    WorkingIndicator / BackgroundTasksWait rows still name active work. Previous user prompts are
    `position: static; z-index: auto` only under `.code-shell--ide`; Agent keeps its sticky reading prompt.
    Copy chat drops Agent's corner-toolbar right reservation and sits 12px from the IDE pane's right edge.
  - **Per-edit change highlighting is separate from once-per-file tab opening.** `noteAgentChanges`
    receives every recorded before/after (`agentChanges.ts`, `diffLines` from the small BSD-3 `diff`
    package, with a bounded coarse diff above 1.5M combined chars), while `noteAgentEdits` retains its
    turn-level dedupe. Monaco decorations mark added/modified/deletion-anchor lines, with overview and
    minimap markers; the review bar has Jump / previous / next / Review diff / Dismiss. Automatic reveal
    requires Follow, a clean non-conflicted buffer, an empty selection, and `content === snapshot.after` —
    highlight state can arrive before the async tab refresh, so never spend the one reveal on old text.
    The body is a flex column: breadcrumbs/review/conflict rows take space instead of covering Monaco.
  - **Agent notes sit UNDER the edited file** (`AgentNotes.tsx` + pure `agentNotesModel.ts`):
    the summary names the actual changed declarations/selectors extracted from the exact before/after diff
    (with a line-location fallback), and a **Why** line quotes the user request that triggered the edit.
    `useChat` passes the last visible user request through `noteAgentChanges`; `agentChangeNarrative` builds
    the summary without a model call and never invents a rationale. Accurate +/− line totals, range pills
    and Review diff all read the same `AgentEditSnapshot`. Relative-import chips open project files through
    extension/index candidates. The panel is bounded, collapsible, responsive, and derived only from the real
    edit/content. Range navigation is disabled for unsaved/external-conflict buffers instead of presenting a
    dead button; notes disappear when the agent highlight is dismissed.
  - **Editor chrome uses one fixed horizontal guide** (v1.32.11): `.code-ide-editor` owns
    `--code-ide-content-inset: 12px`, shared by tabs, breadcrumbs, the change bar, and BOTH the
    Agent-notes header and body. Monaco's gutter is pinned with `lineNumbersMinChars: 4`, so crossing
    1,000 lines no longer shifts code content and the notes never move relative to the editor chrome.
    Do not reintroduce a one-off body padding or a three-digit gutter.
  - **Search-result reveal is request STATE, not a fire-and-forget event** (v1.32.8):
    `CodeSection` owns a `SearchRevealRequest { id, path, lineNumber, column, endColumn }` and passes
    it through `IdeEditor` to `CodeEditor`. This fixes the mount race where a hit opened a new tab
    (or left a pinned Changes/Plan view) and the old window event fired before Monaco had a listener.
    `CodeEditor` waits for the matching `filePath` + model, sets BOTH the selection and a persistent
    `code-search-reveal-highlight` decoration, centers the range, and reports the request id consumed.
    Repeated clicks on the same hit still work because each request gets a new id.
  - **Explorer + navigation (v1.32.4)**: local theme-aware SVGs (`FileIcon.tsx` + pure
    `fileIconModel.ts`) replace DIR/FILE/extension badges and are shared by tabs, Open Editors and Quick
    Open. `FileTree` reveals active-file ancestors (with cancellation and Windows-safe path boundaries);
    collapsed-folder marks aggregate ALL decorated descendant paths, not just loaded children. Open
    Editors is collapsible and activation-only so it cannot bypass unsaved-close confirmation. The tab
    context menu has Close / Close Others / Close Saved (bulk actions ALWAYS preserve dirty buffers),
    Reveal in Explorer, Copy Path and Review Diff. Cmd/Ctrl+P opens editor-scoped Quick Open: open tabs
    are immediately available, then a bounded lazy index (12,000 files / 1,500 directories) excludes
    .git/node_modules/target/dist/build/output directories. Breadcrumbs reuse `quickOpenEntryFor`.
    Minimap is Auto/On/Off (`chatoss.code.ide.minimap.v1`; Auto starts at a 720px editor width).
    Conversations collapses to an active-title/status row (`chatoss.code.ide.conversationsCollapsed.v1`)
    and supports ArrowUp/ArrowDown/Enter/Escape from search.
  - **🔴 `CodeEditor`'s `ideStyle` has NO toolbar, so `.code-editor--ide` MUST override the base
    grid** (`grid-template-rows: minmax(0, 1fr)`). Without it the base `.code-editor` rule's 36px
    toolbar row claims the only child and Monaco renders into a 36px strip at the top — the reported
    "I select a file and can't see it in the middle" bug. The harness pins this with a synthetic
    `.code-ide-body > .code-ide-monaco > .code-editor--ide` probe (the browser has no Tauri bridge, so
    it cannot open a real tab).
  - **Monaco in the IDE** uses `CodeEditor`'s `ideStyle` (adaptive/manual minimap, no soft wrap, 13px) with
    `path={filePath}` so `@monaco-editor/react` keeps one model per file (undo/cursor survive tab
    switches), and auto-saves on editor blur (`onBlur` → `code.saveTab(path)`, VS Code's
    `onFocusChange`). The editor is still a controlled `value` — if you ever see the cursor jump on an
    external reload, the fix is to switch to `editor.setModel` on a model registry, not to add more
    `value` plumbing.
  - **Syntax highlighting comes from `src/components/editorLanguage.ts`.** Every Monaco surface
    (editor, Changes, DiffView, Worktrees) imports `getLanguage` through `CodeEditor`. 🔴 Map to ids
    Monaco actually registers — an unknown id silently renders as plain text, which is how Swift,
    Kotlin and most non-TSX files lost highlighting. The table covers native/JVM/scripting/web/
    data/config/shell/query/template formats, handles whole names (`Dockerfile.dev`, `.env.local`,
    `Gemfile`), and maps TOML to Monaco's shipped `ini` grammar (Monaco has no TOML grammar).
    `editorLanguage.test.ts` pins 70 checks, including the presence of the Swift/Kotlin tokenizers in
    the installed monaco-editor package.
  - **Queued messages** (`.code-queued`) are direct pane children while the composer sits in a padded
    wrapper. The global strip is `min(100%, 760px)`, so `.code-chat-pane > .code-queued` must use
    `--code-content-w`; otherwise it runs edge-to-edge in the narrow IDE chat column while the input
    stays inset (the reported "queued message wider than the input").
  - **Verification harness: `scripts/harness/ide-layout-check.mjs`** — 105 checks against the
    built bundle in headless Chromium: toggle placement, grid geometry (sidebar/editor/chat edges,
    incl. sidebar+chat hidden together), ⌘J bottom terminal both ways, Changes/Kanban true toggles
    from the toolbar, Explorer scrollability, the IDE sidebar carrying NO chat lists while Agent keeps
    them, Monaco filling the space left by breadcrumbs/review rows, oversized real chat-resize drags at
    1280/900/720px, right-aligned Copy chat, queued-strip/composer width equality, Quick Open
    focus/dismissal, minimap preference cycling, Conversations collapse/search, static IDE prompt
    positioning, expanded AND collapsed title-band clearance, the corner-cluster reservation (1280 AND
    900px), the four-row action list in BOTH views, and the round trip back to the 4-column Agent grid
    without popping the drawer. Run `npm run build && node scripts/harness/ide-layout-check.mjs` after
    touching the Code shell. Pure model tests: `ideModel.test.ts` (67 checks),
    `IdeChatList.test.ts` (8), `agentChanges.test.ts` (15), `fileTreeModel.test.ts` (17),
    `quickOpenModel.test.ts` (11), `ideChatLayout.test.ts` (8), `ideNavigation.test.ts` (14),
    `editorLanguage.test.ts` (70), plus `cargo test git_status_porcelain_tests`.

- **Workspace state lives at the app root** (`useCodeSession.ts`, created in `App.tsx`): the open
  project folder, the open file (`{path,name,baseline,content,dirty}`), the active work-area tab, and
  the **live PTY session id ref**. Like the Kanban store/engine, it's threaded into `<CodeSection>` as
  props so a section switch (which unmounts the section) doesn't kill a running terminal or turn.
- **The agent engine** (`useChat.ts`) is a near-clone of `useKanbanChat.ts` — same Codex-style
  tool loop, retry-on-`StreamInterruptedError`, per-conversation
  run registry, `ask_question`, and the **two honesty invariants** (replay the real tool exchange via
  `replayTurns`, never the `⚙` display lines; a once-per-turn **self-verification** pass that confronts
  the model with the files actually changed — `executor.recordedChanges`, the ground truth — when it
  claims a change nothing recorded). The one structural difference: the tool executor is **async**.
- **🔴 The engine's file layout (after the 0.9.6 split — `useChat.ts` was 5,887 lines).** The hook
  is still the front door and re-exports the moved names, so `from './useChat'` import sites are
  unchanged. Around it:
  - **`codeEngineTypes.ts`** — the public contract: `CodeChatEngine`, `TurnOptions`, `QueuedMessage`,
    `ProposedTask`, `CodeMode`, `CodeAutonomy`, `isReadOnlyMode`, `isOrchestrateMode`.
  - **`codeAgentTools.ts`** — the 6 engine-owned tool schemas + **`assembleCodeTools`**, the ONE
    assembly point (the request, the pre-send budget check and the footer gauge must price the same
    schemas). Add a tool here, never inline at a call site.
  - **`codeTurnHelpers.ts`** — dependency-free pure helpers (`endsWithOpenQuestion`,
    `resolveProjectRoot`, `execTimeoutMs`, `readCallArgs`, `optInt`, `createTitle`), unit-tested by
    `codeTurnHelpers.test.ts` via `npx tsx`.
  - **`useWorktreeOps.ts`** — the whole git-worktree lifecycle (create / adopt / merge / leave /
    delete / the same-branch conflict prompt) plus this engine's half of the **worktree janitor**
    (`worktreeJanitor.ts`: it publishes its chats with `registerJanitorChatSource` and schedules the
    background sweep — see "Worktree lifecycle cleanup" below).
  - **`turn/`** — the tool-dispatch handlers (see the next bullet).
- **🔴 The tool dispatch lives in `code/turn/*.ts`, one module per handler GROUP; the chain in
  `useChat.ts` is ROUTING ONLY.** It used to be one flat ~1,100-line `if/else` reaching straight
  into ~30 enclosing closure variables, which is exactly why it had no coverage: it could only run
  inside a live React hook with a Tauri bridge behind it. Each handler now takes an explicit
  **`callContext`** and returns **`'next' | 'endTurn'`** in place of the loop's `continue`/`break`, so
  it is drivable from a plain object in a `npx tsx` test.
  - **`turn/toolContext.ts`** — the base context every group narrows. **🔴 Every live read on it is a
    FUNCTION** (`conversation()`, `isSubagent()`, `models()`, `boards()`), never a snapshot, because
    the turn loop is built once per engine instance and a captured prop is pinned to mount time (see
    the next bullet). Also `readOnlyBanner`/`readOnlyBlockedMode`.
  - **`turn/accumulator.ts`** — `appendBlock` + `gearLine`: the display separator guard and the
    `⚙ \`tool\` — detail` format, in one place instead of ~29 hand-typed template literals. The loop
    exposes them as `note()` / `gear()` alongside `patch()` / `withRunningTool()` / `toolResult()`.
    **Use those four; never re-type `acc += \`${acc ? '\n\n' : ''}…\`` or `messages.push({role:'tool'…})`.**
  - **`turn/pendingSubagents.ts`** — `scanSubagents`, the ONE answer to "are any of this
    orchestrator's sub-agents still working?" It was three hand-rolled copies that had drifted (only
    one folded in the ids spawned this turn), and a missed sub-agent means the guard lets the
    orchestrator do the work itself.
  - **`turn/reloadRecovery.ts`** — the pure rules for a PARKED ORCHESTRATOR surviving a web-view
    restart / relaunch (owner liveness, interrupted-vs-finished, the continue/rearm/offer policy, the
    notice + card text). See the "🔴 A parked orchestrator survives a web-view restart / relaunch" bullet below.
  - The nine groups: **`interactionHandlers`** (update_plan · end_conversation · ask_question ·
    request_agent_mode · propose_task) · **`orchestrationHandlers`** (🎼 spawn/check/message/stop/list +
    view_subagent_conversation) · **`createHandlers`** (publish_app · publish_to_store · search_docs · preview_check) · **`worktreeHandlers`**
    (merge/leave) · **`shellHandler`** (run_command + the whole approval gate, `approveCommand`
    included) · **`httpHandler`** (agent_http_request — the agent's raw HTTP reach; see the
    debugging-reach bullet below) · **`externalHandlers`** (web · agents_index · MCP · installed-app tools) ·
    **`boardHandler`** (Kanban incl. `plan_board`) · **`fileHandlers`** (the fallthrough:
    read/file_info/list_dir/search/write/edit + the read cache, fold and edit-retry bookkeeping).
    Their per-group context types meet in `CodeTurnToolContext`, so a missing dependency fails to
    compile **at the dispatch site**.
  - **🔴 The agent's DEBUGGING REACH (why these exist — the "Server tool request failed" lesson).**
    A provider/API 400 names the wrong subsystem as often as not: that bug's error string blamed the
    server tool, while the real cause was `tool_choice:'required'` — found only by POSTing the exact
    failing request to the live API and bisecting fields. So the Code agent has two tools built for
    physical experiments, keep both:
    - **`agent_http_request`** (`lib/agentHttp.ts` pure core + `turn/httpHandler.ts` gate + Rust
      `agent_http_request` command) — issue a real HTTP request and read the real response. Plain
      GETs run unasked in every mode INCLUDING read-only Plan/Ask (a read is a read); any
      method/headers/body pauses on the same approval card as run_command in Agent/Auto, is
      auto-denied for sub-agents (nobody to approve), and is blocked in read-only with the standard
      refusal. Response secrets are redacted (`redactSecretsIn`) BEFORE the result is recorded, so a
      key never enters history or a cloud model's context; the SSRF guard (public IPs only, pinned
      connection, no redirects, 25 MB cap) is the Rust side. Never available to .aip apps.
    - **`run_command` `cwd` arg** — resolve a name/path against `recentProjects` (the SAME whitelist
      the file tools' `project` arg uses — folders the user has themselves opened, never an arbitrary
      path) and run the command there. This is the cross-repo debug move (`grep` the sibling web-app,
      `git log` another project); the result echoes `(cwd: …)`.
    - **The debugging doctrine** (`DEBUG_DOCTRINE`/`SELF_FORENSICS_HINT`/`DEBUG_TRIAGE_HINT`/`CAPTURE_THEN_TEST_HINT` in
      projectContext.ts) teaches reproduce-then-bisect, where this app's own evidence lives
      (`~/Library/Application Support/com.chatoss.desktop/chatoss.db` — `items` table, `data` column
      carries conversations with `replayTurns`), and — in `DEBUG_TRIAGE_HINT` — the bug-report
      triage protocol, differential testing, arm-errors-first, the prod/dev bisect, and
      symptom-verified ≠ component-verified (the human-repo versions of those rules live in
      "🔍 Debugging & verification rules" above). If you touch the doctrine, keep it honest: it names
      only tools/behaviors that actually exist.
    - **The PR-review protocol** (`PR_REVIEW_HINT` / `PR_REVIEW_HINT_READONLY` in projectContext.ts)
      is what every mode EXCEPT the dedicated **PR Review mode** carries (that mode has its own
      doctrine, tools and gates — see "🔎 PR Review mode" below, and it skips this hint). It makes
      GitHub PR review findings-first and CI-honest: review at the PR's head commit, read check
      runs before ANY testing claim, treat local setup (installs/migrations/a test DB) as silent table
      stakes that never appears in a comment, deliver Blocking/Non-blocking and High/Medium/Low findings
      to the user BEFORE anything is posted, and — only when the user asks — post ONE pending review
      (full 40-character head SHA, right-side diff anchors, attach-then-submit) written as the user's
      own reviewer with no process or environment narration. 🔴 **The review body is EMPTY by default**
      (2026-10, after "CI is green at dac6638…" went onto a teammate's PR): never restate the page
      (title, description, commits, file list, CI, existing comments, your own comments), never write
      the head SHA / "CI is green" / a file inventory / "N notes inline", and a finding with no diff line
      STAYS WITH THE USER — it used to be allowed into the body, which is how a cross-PR merge gate
      ended up on the wrong PR. Read-only Plan/Ask get the variant that can review a public PR but
      routes posting to `request_agent_mode`; Create/Remix don't carry it.
      Pinned by `src/code/prReviewPrompt.test.ts`; the story + checklist live in
      `docs/pr-review-runbook.md`.
    - Tests: `src/lib/agentHttp.test.ts` + `src/code/turn/httpHandler.test.ts` lock the gate, the
      redaction, and the sub-agent/read-only refusals; `shellHandler.test.ts` locks the cwd override.
  - **Only two things stay inline**, because they are about the tool BATCH rather than any one call:
    the 🎼 orchestrator guard and the `edit_file`/`read_file` circuit breakers.
  - **Contract for every handler:** push **EXACTLY ONE** tool result per call (`ctx.toolResult` — a
    dangling call is padded by `lib/cloudMessages`, but that pads a placeholder and loses the real
    result), and **return `'endTurn'` rather than throwing**, so paired results stay contiguous.
    `turn/testContext.ts`'s `expectOneResult` checks precisely that, which `tsc` cannot see.
  - **How to add a tool:** schema in `codeAgentTools.ts` (never inline), handler in the group module
    that fits, one arm in the routing chain, and extend that group's `.test.ts`. Impure dependencies
    (file I/O, `agentExec`, the installer, the prober) are **injected through the context**, not
    imported, so the tests can stub them — `lib/previewProbe` can't even load in a bare `tsx` process.
  - **The tests ARE the harness this engine didn't have.** `for f in src/code/turn/*.test.ts; do npx
    tsx "$f"; done` — ~550 assertions. (Run the whole repo's suite with the `find` command in golden rule #4 —
    these are the files the `src/lib`+`src/code` globs miss.) A handler's fake context is typed as the real
    context, so `tsc` now fails when a handler gains a dependency the fixture lacks — but only if you add the
    member to the fixture rather than loosening its type. They exist because `tsc` catches a type mismatch but not a
    same-typed value wired to the wrong parameter, nor a branch that forgets its tool result.
- **🔴 `streamAssistantReply` is created ONCE per engine instance and never rebuilt.** Its
  `useCallback` deps are `[patchMessage, setRunStatus, updateConversation]`, all three of which are
  `useCallback(…, [])`-stable. So **anything the loop reads directly from props or from a sibling
  `useCallback` is pinned to mount time.** This silently broke three things at once (fixed 0.9.6):
  `chat.models` is `[]` at mount (App.tsx loads models async), so the `spawn_subagent` picker resolved
  no effort levels for local thinking models; Settings → "always use the orchestrator model" was never
  observed; and `propose_task` stamped every chip with the model active at app launch. **Anything the
  loop needs live must go through a ref** — `chatRef`, `proposeTaskRef`, `mergeWorktreeRef`,
  `removeWorktreeRef`, `reconcileWorktreeRef`, `runTurnRef` all exist for exactly this reason. Do NOT
  "fix" a staleness bug by widening the loop's dep array: that rebuilds the loop mid-stream.
- **🔴 Any UI state a tool sets before an `await` must be cleared in a `finally`.** Four dispatch
  branches (web tools, `agents_index`, MCP, the code file tools) set `message.runningTool` and cleared
  it on the happy path only, so a tool that THREW left the "⚙ running…" spinner stuck for the rest of
  the session — the turn's outer catch reset `turnLive` but not this. Use the loop's
  **`withRunningTool(name, detail, fn)`** helper, which clears in `finally`; the outer catch now also
  clears `runningTool` as a backstop. The same shape applies to `askUser`: every pause site must
  restore `setRunStatus(id, 'running')` after the await, or the chat sticks at 'awaiting'.
- **🔴 The live token gauge must stay O(1) per streamed chunk.** `patchLiveTokenEstimate` is called on
  EVERY chunk. It used to call `estimateRoundTokens(roundMessages, …)`, which re-walks the whole fitted
  request and `JSON.stringify()`s every `tool_call` in it — and `write_file` calls carry entire file
  bodies, so a long coding turn re-serialized every file it had written, per token. The prompt half is
  constant for a round, so it is hoisted out of the chunk loop (`roundPromptTokens`). Never move an
  O(history) computation back inside a per-chunk path.
- **The toolset** (`lib/codeTools.ts`): `read_file` (optional `start_line`/`end_line` for range reads; `L<n>:` prefixed output; ~8k cap on ranges), `file_info` (lines + bytes without reading content), `list_dir`, `search` (ripgrep with a grep fallback via `exec_command` — see the search-reliability gotcha below; optional `context_lines` 0–5 and lower default line cap), `write_file` (create/overwrite), `edit_file` (**exact-string replace**; errors include closest-line context and occurrence line numbers), all addressed by path **relative to the project root and contained within it** (no `..` escape). Plus **`agents_index` / `read_agents_section`** (`lib/agentsIndex.ts`) for section-scoped AGENTS.md reads instead of loading the whole file. Plus `run_command` (advertised in **Agent mode only** — see directory invariant below) and `ask_question`, which the loop intercepts (the executor is file-ops only).
  **`edit_file` is str_replace, NOT a unified-diff `apply_patch`** — deliberately, because small local models reliably botch diff context/line numbers; "name the exact text" (with self-correcting `old_string not found / not unique` errors) is the same name-addressing lesson as the Kanban tools.
- **🔴 Every tool schema's `required` keys must also exist in that object's `properties`.** Gemini's provider rejects the entire request when they differ; more permissive providers may accept the invalid schema but leave the field out of generated calls. `edit_file` once required `old_string` without advertising it, which both caused Gemini 400s and made other models loop on malformed edits. `lib/codeToolSchemas.test.ts` guards the Code definitions recursively.
- **🔴 A write tool must NEVER read a missing argument as `""` — and must never interpret the text it writes (v1.28.4).** Through v1.28.3, `edit_file` read its fields with `str(args, …)`, which returns `""` for an absent key. deepseek-v4.1-flash:cloud sends `edit_file` as `{ path, old_string, new_text }`, so the "replacement" was `""`: every edit silently **deleted** `old_string` and still answered `Edited <path>.` A sub-agent damaged five files in a user's repo before its scratch probe (`BBB`→`ZZZ` left neither; `AAA`→`AAA-INSERTED` deleted `AAA`) exposed it. An absent `write_file` `content` likewise truncated the file to `Overwrote … (0 characters)`. **Ollama never validates arguments against the schema** — `required` is advice to the model, not a check — so the executor is the only place the contract holds. The rules, in `readWriteArg` (`lib/codeTools.ts`):
  - A key that was not sent is an **error that lists the received argument names**. Deletion and an empty file need an explicit `""`.
  - Other harnesses' **unambiguous** spellings are accepted: `old_str`/`new_str`/`file_text` (the Claude/OpenHands text-editor tool), `oldText`/`newText` (MCP filesystem), `new_text`, `contents`. Two spellings that disagree, or an object/array value, are errors, never a guess.
  - The same line had a second bug. `before.replace(oldString, newString)` expands `$'` `$&` `` $` `` `$$` in the replacement even when the pattern is a plain string. So `'$'` pasted the rest of the file after the match, and `DO $$` became `DO $`, which a user's agent hit in `seed.sql` a day earlier. **Splice by index; never pass model text as a `String.replace` replacement.**

  The legacy `engineService/serviceTools.js` executor always had both guards; they were lost when the Code surfaces moved onto `codeTools.ts` (same class as "THE REGRESSION THIS ALMOST SHIPPED" under ENGINE UNIFICATION: what the SOURCE did that the destination never had). `lib/codeTools.test.ts` drives the real executor through a fake Tauri bridge: 24 checks, 17 of which fail on the v1.28.3 code.

  **Diagnosis method that found it:** read the failing call's real arguments from the stored conversation, not the agent's description of the symptom. Long assistant messages are offloaded to `~/Library/Application Support/com.chatoss.desktop/blobs/<sha256>`, and a `messages` row holds only a `{"__chatoss_blob":"<sha>"}` pointer, so `sqlite3` on `chatoss.db` alone finds nothing. The blob's `replayTurns[].tool_calls[].function.arguments` showed `new_text` in one read.

  **Related (v1.28.5): no write tool may save text that ends with a history placeholder.** The dispatch loop refuses those calls before any executor runs. See "📏 The context architecture" → Aging for why models send them.
- **The ADVERTISED tool surface lives in `code/codeAgentTools.ts` — schemas + `assembleCodeTools`,
  the single gatekeeper for what a turn may call; the DISPATCH stays in `useChat.ts`.** It was
  split out of the hook precisely so it can be tested: importing `useChat.ts` drags in React, the
  Tauri bridge, and the DB layer, so the one function deciding the Code agent's entire capability set
  had no coverage. Keep the module **pure** (schemas + array assembly, value-importing only pure
  modules) so `npx tsx src/code/codeAgentTools.test.ts` keeps working. The test locks, across EVERY
  boolean combination of the assembler's flags (1,024 now; it was 256 when this was written — the count
  grows with each flag, so don't trust a number here): read-only Plan/Ask never advertises `write_file`/`edit_file`/`run_command`/
  `publish_app`/`publish_to_store`/`merge_worktree`/`leave_worktree` but still offers `request_agent_mode` +
  `end_conversation` + `ask_question`; **zero** Kanban tools until a board is `@`-attached (not even
  `get_board`), and the project-level four (`HYBRID_PROJECT_TOOLS`) stay off even *with* one attached;
  read-only + attached board narrows to `get_board` alone; Orchestrate adds exactly the 5 sub-agent
  tools and removes nothing, and read-only suppresses them; Create adds `search_docs` in every mode
  but `preview_check` only outside read-only; `isOpenRouter` (not `isCloud`) gates the client-side web
  tools; and no flag combination produces a duplicate tool name. **A regression here does not throw
  — it silently widens what the model may do,** so extend the test whenever you add a mode or a flag.
- **🔴 There is deliberately NO turn-phase system (recon/execute gating) — do not reintroduce one.** An earlier "agent efficiency" pass added `lib/turnPhase.ts`: each Agent-mode turn started in a **recon** phase where only read tools were dispatchable (first ~10 calls), and every other call — including `run_command`, `ask_question`, `update_plan`, and `propose_task` — was bounced with `Error: <tool> is not available in recon phase`. That error is unactionable (there is no "switch phase" verb), invisible in the transcript (no `⚙` line), and models took it literally and *stayed* wrong for the rest of the turn: "I have no shell tool available" (so a user's explicit "git pull main first" silently failed), "only an execute phase allows propose_task" (so task chips never appeared), and the internal jargon leaked into user-facing replies ("I see the project is in a 'recon phase'"). In Plan/Ask the gate even pre-empted `request_agent_mode` — the switch-to-Agent banner flow. The whole module was removed (user decision, 2026-07-02): every advertised tool is callable at any point in a turn; sequencing comes from prompts, and read-only enforcement lives with each mutating handler's own `readOnly` block (which renders the proper banner). The surviving efficiency machinery (all independent of phases): **within-turn compaction** (`lib/toolFold.ts`) keeps each bulky `read_file` result in context for the REST OF THE TURN and folds it only when a newer read of the same file fully covers it (supersede) or when the turn ends (replay compaction) — never merely because the model "saw it once": the model is stateless per request, so one-round folding erased its working set and caused an endless re-read ping-pong (model reads half A → next round half B's content folds → re-reads B → A folds → …, the 2026-07-15 "cached hashes without content" bug); `fitToContext` remains the backstop for oversized turns; **`FileReadCache`** (`lib/fileReadCache.ts`) short-circuits duplicates only inside one assistant tool-call batch and is cleared after the next inference; **`EditRetryTracker`** (`lib/editRetryTracker.ts`) injects a stop-guessing directive after 3 `edit_file` failures on one path, and a fourth edit without the requested recovery read hard-stops that tool batch. These timing/circuit rules are load-bearing: folding before the next request meant the model saw only `[cached read: … hash …]`, while the cache made “use read_file again” return only another hash; malformed `edit_file` calls then repeated forever because every failed call counted as activity. Recovery system notices must also come AFTER all contiguous tool results so OpenRouter's tool-call IDs stay paired. After a turn that changed files, the engine runs **`npx tsc --noEmit`** once via `agentExec` and annotates the transcript.
- **Directory / cwd invariant (don't regress):** `serializeProject()` includes `Root`, folder name, **git branch** (from `useCodeSession.gitBranch`), and an explicit `run_command cwd: … — never ask the user which directory`. `run_command` is in the advertised tool list in Agent mode; tool results echo `(cwd: …)`. If the model calls `ask_question` about directory/project root/cwd while a project is open, the engine **auto-answers** with the Root path instead of pausing the user (`isWorkspaceDirectoryQuestion` in `lib/agentsIndex.ts`). `WORKSPACE_HINT` / `EFFICIENCY_HINT` in `projectContext.ts` reinforce this; `ASK_QUESTION_HINT` forbids questions answerable from workspace context.
- **🔴 The system prompt must only describe tools the mode actually advertises.** Plan/Ask (read-only) turns don't advertise `edit_file`/`write_file`/`run_command` — so every prompt piece has a read-only variant with no mention of them: `CODE_AGENT_INSTRUCTION_READONLY`, `CODE_TOOLS_HINT_READONLY`, `WORKSPACE_HINT_READONLY` (all `projectContext.ts`), `serializeProject(…, { readOnly })` swaps the `run_command cwd:` line for a neutral one, `EFFICIENCY_HINT`/`GIT_WORKFLOW_HINT` are Agent-only, and the `isWorkspaceDirectoryQuestion` auto-answer drops its "proceed with git/shell commands" wording in read-only. **Why:** the Agent instruction used to say "run shell commands with run_command" unconditionally; a Plan-mode model checked its actual tool list, found no `run_command`, and told the user "I genuinely cannot run shell commands / the app must be broken." A prompt that promises an unadvertised tool reads as a bug to a literal-minded model — keep prompt and toolset in lockstep whenever advertising changes.
- **`read_file`/`list_dir`/`search` accept an optional `project` argument to peek at a SIBLING/outside
  project (read-only — the write tools take no `project` arg; the `write/delete_file_in_project` Rust
  commands exist only to pin the agent's OWN-project ops per call and are never wired to a sibling
  root).** `resolveProject()`
  (`lib/codeTools.ts`) resolves the model-supplied name against `recentProjects` (the same whitelist
  the project-selector dropdown shows — every folder the user has personally opened before, never an
  arbitrary filesystem path) by exact path, then folder name, case-insensitive with substring fallback
  and **helpful miss/ambiguity errors**, the same name-addressing convention as everything else. The
  system prompt proactively lists other known projects (`otherProjectsHint` in `projectContext.ts`) so
  the model discovers this without needing a miss error first. Plumbing: `list_dir`/`search` need no
  Rust change — `list_directory` and `exec_command` were already unconfined (arbitrary absolute
  path/cwd; see the path-confinement note above and the search gotcha below), so JS just resolves the
  sibling root and passes its path through. `read_file` DOES need one — the existing `read_file` Rust
  command is confined to the single managed `ProjectRoot`, so a new command `read_file_in_project(root,
  path)` takes an explicit root instead, reusing `confine_to_root` (already generic on `root: &Path`)
  for the identical defense-in-depth. Keeping this read-only (no analogous write command) was a
  deliberate scope decision — the ask was "search/read", not "edit another project from this chat".
- **🔴 One project root per chat — everything follows the ACTIVE conversation (don't regress).** A Code
  chat is bound to `CodeConversation.projectRoot`, and a turn runs THERE — never just "whatever folder is
  open": `runTurn` resolves `convo.projectRoot ?? open folder` and uses that one value for the system
  prompt's Root, the tool executor, `run_command`'s cwd, and the awaited `set_project_root` re-assert.
  Selecting a chat re-roots the on-screen session to match (the lockstep effect in `useChat.ts` calls
  `openProject`), so the footer project selector, branch picker, file tree, terminal, and Rust confinement
  root always agree with the chat on screen. The executor's file ops are also **root-EXPLICIT per call**
  (`read/write/delete_file_in_project(root, …)` in `main.rs`, wrapped in `desktop.ts`) so a BACKGROUND
  turn keeps operating on its own project even while the user works a different project's chat on screen —
  the managed `ProjectRoot` now backs only the editor surface (open/save/revert/reload) and the git branch
  commands. History (the bug this kills): the open folder, the chat's project, and the Rust root were three
  loosely-coupled authorities; when the open folder ≠ the active chat's project, read tools resolved paths
  against one root but were confined against the other ("Access denied: … resolves outside the open project
  folder") while agent-mode reads hit the wrong repo entirely (ENOENT in a sibling repo) — and the footer
  showed a different project than the chat was acting on. One authority now: the conversation.
  **Every agent-reachable file op must honor this** — `agents_index`/`read_agents_section` were the last
  holdouts, reading AGENTS.md via the managed-root `readFile`: a conversation bound to a project that
  wasn't the OPEN folder (e.g. spawned from a task card created in another project) was denied by the
  Rust confinement and misreported **"No AGENTS.md in project root"**, so the agent silently ran without
  the repo's rules (fixed 2026-07-15 → `readFileInProject`). If you add a new agent tool that touches
  files, use the `*_in_project` commands with the conversation's root — never the managed-root variants.
- **Path confinement is TWO layers (defense-in-depth) — don't regress this.** Since the agent drives
  `read_file`/`write_file` from a local LLM, a stray/hostile path must not escape the open project.
  Layer 1 is the JS executor's `resolveWithin` (`lib/codeTools.ts`) — purely *lexical* (`..` blocked, no
  symlink resolution). Layer 2 is **Rust** (`src-tauri/src/main.rs`): `read_file`/`write_file` confine
  every path to an allowed root that is **canonicalized in Rust** (`confine_to_root`), so they also catch
  **symlink escapes** the lexical check can't see. The root is the open project folder, pushed to Rust
  via `set_project_root` (wrapped in `desktop.ts`) from the `projectRoot` effect in `useCodeSession.ts`
  on mount + every open/close; **no root set → file access denied (fail closed).** The `readFile`/
  `writeFile` signatures in `desktop.ts` are unchanged (the root lives in Rust managed state, not in
  their args). Tradeoffs to know: a symlink *inside* the project pointing *outside* it is intentionally
  **not** readable/writable through these commands, and `list_directory` is deliberately **not** confined
  (it lists dirs but reads no file contents — listing isn't the barrier).
  - **`confine_to_root` handles a target whose parent directories don't exist yet.** There's no `mkdir`
    tool — `write_file` is the only way to create something, and an agent scaffolding "from scratch"
    routinely writes its first file into a chain of brand-new subdirectories (e.g.
    `weather-app/src/App.jsx` when neither `weather-app/` nor `src/` exist). `confine_to_root` walks UP
    from the full candidate one component at a time until it finds the deepest ancestor that actually
    exists (canonicalizing each attempt, so a real symlink partway up is still resolved faithfully), then
    treats everything below that ancestor as new — UNLESS that new tail still contains an unresolved
    `..`/`.` (only meaningful once the missing dirs exist), which is rejected as an escape attempt rather
    than guessed at. `write_file` then `create_dir_all`s the confined target's parent before writing. **This
    is the fix for a real bug:** the old code only canonicalized the *immediate* parent, so creating a file
    one level into a new subdirectory failed with a raw "No such file or directory" Rust error — which a
    small local model reliably misreports to the user as a permissions/sandbox problem ("not allowed
    outside the current directory") since it doesn't parse IO errors well (see the confabulation lesson
    above). Covered by `#[cfg(test)] mod confine_to_root_tests` in `main.rs` (`cargo test` from
    `src-tauri/`) — run these if you touch `confine_to_root` again, including the adversarial case where a
    `..` sits past a directory that doesn't exist yet (must still be denied, not silently followed once
    that directory is later created).
  - **The Rust root can lag the JS `projectRoot` by a tick.** `set_project_root` is pushed from a
    fire-and-forget (`void …`) effect in `useCodeSession.ts`, so a turn starting in the same tick as an
    open/switch (e.g. a proposed task opening its project then immediately running — see `propose_task`
    below) could race a tool call ahead of Rust's update and get denied against the old/no root even
    though the UI already shows the new project open. `useChat.ts`'s `runTurn` re-`await`s
    `setDesktopProjectRoot` with the TURN's root — the conversation's project — (swallowing errors; it's a
    redundant confirm, not a new authority) before building the turn, so every turn starts from a Rust
    root that matches the chat it belongs to.
- **Commands run through `agent_exec`** (Rust, `pty.rs`), not the interactive shell: a captured,
  **timeout-bounded** run (the **user's login shell** `-lc` — see the env note under "Two exec paths" —
  killed if it overruns so a stray `npm run dev` can't hang the
  turn) that **echoes the command + output into the visible terminal** (`pty://output/<id>`) while
  returning a bounded captured tail + exit code for the tool result. **🔴 The timeout is COMMAND-AWARE
  (`execTimeoutMs` / `LONG_RUNNING_CMD` in `useChat.ts`): the default is 120s, but genuinely
  long-running commands — release builds (which upload to Apple's notary service, ~10-15 min), CI waits
  (`gh run watch`/`gh pr checks`), cold `cargo build`/`cargo test`, and installs — get 30 min** so the
  agent can START a long op and WAIT for the real result instead of the 2-min cap killing it mid-build
  (that's what forced the old "hand off the Mac steps" behavior). If the watch is cancelled or
  interrupted but the job hasn't finished, restart the watch. Keep restarting until the job reaches a
  final state. A legitimately long run is never cut off —
  the per-round `guardThinking` (90–120s) only bounds short thinking stalls, not command exec. It is also
  **cancellable**: the caller mints an `execId`, ties it to the turn's `AbortSignal` (`agentKill(execId)`
  on abort), and Rust polls a per-run flag (`AgentExecRegistry`) and kills the child so **Stop** terminates
  a slow build promptly instead of waiting out the timeout (result then has `cancelled: true`, exit -1).
  Gated by the engine's **autonomy default** — `useChat`'s `autonomy` param, fixed at
  `auto-edit-ask-commands` (auto-apply edits, ask before terminal commands). This was once a user-facing
  `AppSettings.codeAutonomy` setting but was **removed from Settings** (the per-conversation Agent/Plan/Ask
  mode is the user's lever now); the `CodeAutonomy` type + the `full-auto`/`ask-everything` branches still
  live in `useChat` if it's ever re-exposed. Approval reuses the `ask_question` awaiting-Promise
  machinery (options Approve/Deny); a denial is fed back as a real tool result so the model continues honestly.
  **Command allowlist** (`lib/commandAllowlist.ts`, Settings → "Always-allowed shell commands"): when
  autonomy is `auto-edit-ask-commands`, commands matching a user-configured pattern (one per line; trailing
  `*` = prefix match) skip the approval card and run immediately. A compound command is allowed only when
  **EVERY** `&&`/`;`/`||` segment matches a pattern — bare `cd` segments are exempt, so `cd /path && git
  diff …` matches `git diff*` — because one benign segment must never approve whatever is chained after it
  (`git diff && rm -rf ~` used to run unprompted off `git diff*` under the old any-segment rule, and prefix
  patterns matched the whole compound string the same way — closed 2026-07-03). An EXACT non-`*` pattern can
  still name a full compound spelled out verbatim. Defaults include `git *`, `gh *`, `npx tsc *`.
  `approveCommand` checks `isCommandAllowed()` before pausing. The `.code-approval` card also offers
  **Always allow git commands** (or a narrower `git diff*`-style pattern) — adds the pattern to Settings
  via `onAddAllowedCommand` and runs the pending command in one click. `GIT_WORKFLOW_HINT` tells the model to chain
  git status → add → commit → push → `gh pr create` without ask_question when the user requests it.
- **System context** (`projectContext.ts`, `serializeProject`): SYNC and built only from in-memory
  state (project root + git branch + the open file's buffer + files changed this session) so it feeds the token
  gauge and the request identically — the agent discovers the rest with `list_dir`/`read_file`/`search`
  (no whole-tree dump). Agent edits to the open file are reflected live (`reloadOpenFile`). For repo rules,
  call `agents_index` then `read_agents_section` — never read all of AGENTS.md in one shot.
- **User prompt bubble** renders inside `.msg-bubble-text` (global, App.css) — `white-space: pre-wrap` so a
  pasted message keeps its line breaks, and a height **clamp + bottom fade** (mask gradient, toggled by the
  measured `bubbleOverflows` flag) so a long paste doesn't become a wall of text; clicking the bubble opens
  the edit composer to read/edit it in full. Code overrides the cap to ~10 lines (`.code-chat-messages
  .msg-bubble-text`, vs Chat's 3) since Code prompts are longer pasted tasks/errors. Mirror this in any new
  transcript — don't dump raw `{message.content}` into the bubble (that was the "giant unformatted block" bug).
- **Attached images render on the SENT user bubble in all three sections.** The engines already persist
  `ChatMessage.images` (data URLs) on the user turn; the panes must render them. Each pane's user message shows
  a `.msg-images` row of `.msg-image` thumbnails (global, App.css) **above** the text, and clicking one opens a
  full-screen **`Lightbox`** (`.lightbox`/`.lightbox-img`/`.lightbox-close`, also global). The image `onClick`
  **must `stopPropagation()`** — the bubble itself is the click-to-edit target, so without it a thumbnail click
  would open the edit composer instead of the viewer. `Lightbox` is duplicated per-pane (ChatPanel, CodeChatPane,
  KanbanChatPane) following the codebase's small-presentational-component duplication convention. If you add a
  new transcript, render `message.images` the same way (Code's `PaneMessage` used to drop them — that was the
  "sent an image, it vanished from history" bug). The **Code composer's attached-image thumbnails** also open
  the same `Lightbox` on click (`Composer`'s `onOpenImage` → `setLightboxSrc`), so you can preview an attachment
  full-screen before sending; the remove `×` still removes it.
  - **Edit-and-resend keeps the message's images (all three sections).** Opening a user message for editing
    seeds an `editAttachments` state from `message.images` (`startEdit(id, content, images)`), the edit
    composer renders them as removable thumbnails (`attachments`/`onRemoveAttachment`, plus add-more via the
    same attach flow), and submit passes them through `engine.editMessage(…, images)` → `runTurn`, so a
    resend keeps the original images unless the user removes them. Chat had this first (`ChatPanel.tsx`);
    Code (`CodeChatPane.tsx` — incl. threading images through the `confirmEditRevert` rewind modal so
    Cancel/Escape restores them) and Kanban (`KanbanChatPane.tsx` — `PaneEdit.attachments`, add gated on the
    EDIT model's vision like its thinking pill) were ported later after the gap was reported — a golden-rule-7
    reminder that a transcript feature in one pane is incomplete until it's in all three. The engines'
    `editMessage(messageId, content, options?, images?)` signatures match across Code/Kanban (Chat's flows
    through `onEditMessage(id, text, images, opts)`).
- **Agent / Auto / Plan / Ask / PR Review / Orchestrate / Launch modes** (per-conversation `mode` on `CodeConversation`; the pill in the composer — that is also the ORDER the pill lists them in, and `MODE_OPTIONS` in `pane/ModeSelector.tsx` is the one source of truth for the list, the order, the one-line descriptions, the `/slash` commands, the typed-command check AND Settings → Default Code mode — all derived, never hand-listed; **Settings → Agents → "Modes in the mode selector" hides modes the user does not use** — see "🎚️ Mode visibility" below). **PR Review is review-only, deliberately NOT read-only** — see "🔎 PR Review mode" below; every "this turn must not write to the project" gate goes through `blocksProjectWrites(mode)`, every "no shell, `request_agent_mode` only" gate through `isReadOnlyMode(mode)`:
  Agent = full tools + edits, but **read-only commands run UNASKED** — `mutativeCommandReason`
  (`lib/commandSafety.ts`) is the gate, so `grep`/`find`/`ls`/`git status` just run and only a command
  that CHANGES something (write, `git commit`, install, build) or is outright risky pauses;
  **Auto = Agent's exact toolset and prompts, with command approval INVERTED** — commands
  auto-run unless they match the destructive blocklist in `lib/commandSafety.ts` (`riskyCommandReason`:
  rm / force-push / reset --hard / sudo / curl|sh / kill / publish / …), which still pauses the
  `.code-approval` card and names the matched risk (`ChatMessage.pendingCommandRisk`, the amber "Flagged
  as risky:" line — an Auto pause must read as deliberate, not flaky). ONE risky `&&`/`;`/`||` segment
  taints the whole command (the opposite polarity of the allowlist's any-segment-matches — correct for
  each direction). The user allowlist still wins first in BOTH modes; the model's prompts don't mention
  approval at all, so Auto needs no prompt variant. 🔴 Never gate read-only behavior on
  `mode !== 'agent'` — use `isReadOnlyMode()` (useChat.ts) or a full-tools mode like Auto silently
  loses its tools (two such gates existed and were fixed when Auto landed). Plan & Ask are **read-only** — the engine
  both filters the advertised tool list AND hard-blocks any mutating call as a backstop (`readOnly` in
  `streamAssistantReply`). Plan adds a "produce a plan" nudge, Ask a "just answer" one (`projectContext.ts`).
  **Orchestrate** is a full-tools mode (Agent/Auto toolset) PLUS six sub-agent orchestration tools
  (`lib/orchestratorTools.ts`: `spawn_subagent`, `check_subagent`, `message_subagent`, `stop_subagent`,
  `list_subagents`, `view_subagent_conversation`) — the model coordinates parallel sub-agents, each a fresh Auto-mode Code conversation
  in its own git worktree that sees ONLY the instructions the orchestrator writes (spawn wraps
  `startAutomationRun` + `createWorktree`). The orchestrator stays on the parent branch. Its prompts
  (`ORCHESTRATE_AGENT_INSTRUCTION` + `ORCHESTRATE_MODE_HINT` in `projectContext.ts`) allow a **bounded
  scoping pass** — read AGENTS.md + search to NAME the files a task involves (never to work out HOW to
  solve it) — and spawn sub-agents **in parallel** (back to back in one turn) when their tasks don't
  overlap; a dependent task waits for its prerequisite. 🔴 **The orchestrator must NOT assume a
  Kanban board is @-attached** — a board is often NOT attached, and the orchestrator must NOT expect one or
  wait for one. The user may simply tell the orchestrator what to do directly (e.g. "do these two things"
  shown in a screenshot) with NO board attached — in that case it skips the board entirely and just does the
  work the user asks, spawning sub-agents as needed. The board-reading step is CONDITIONAL: IF a board is
  attached, the orchestrator reads it (get_board) to see what tasks exist; if NO board is attached, it just
  works from the user's direct instructions (spawning sub-agents as needed) without expecting to read a board
  first. **Hard rule:** ALL code edits (`edit_file`,
  `write_file`, and code-modifying `run_command`) MUST be done by sub-agents — the orchestrator's primary role is to
  DELEGATE, not to do the work itself. EXCEPTION — **git operations are orchestrator-level tasks, NOT sub-agent tasks**:
  the orchestrator CAN and SHOULD run `git init`, `git commit`, `git push`, `gh repo create`, and release tooling ITSELF
  directly via `run_command` — do NOT delegate these to a sub-agent. 🔴 **Version bumps are ALSO orchestrator-level tasks**: the `version` field in `app.json` and any APP_VERSION-style constant are release metadata, not implementation — when merging to main or cutting a release, edit them DIRECTLY with `edit_file`; never spawn a sub-agent for a version bump. 🔴 **Git branch setup is explicitly
  orchestrator work**: when the user asks for "git pull main, then create a new branch", the orchestrator does
  `git pull` and `git checkout -b <branch>` ITSELF with `run_command` BEFORE spawning sub-agents — never spawn a
  sub-agent for git plumbing. Sub-agents are for the actual CODE CHANGES / feature implementation / bug fixes on
  the branch the orchestrator created. The ONE other exception is a direct edit to fix
  something wrong spotted while reviewing a sub-agent's completed work; otherwise always spawn a sub-agent for any code
  change. 🔴 The default branch is "main" (not "master") — see "Git practices" in Golden rules.
  **Which model a sub-agent runs on — THREE mutually exclusive modes under Settings → Orchestrator**
  (`renderDelegationModelFields` in `SettingsModal.tsx`, resolved by `spawnOneSubagent` in
  `turn/orchestrationHandlers.ts`). (1) "Always use this chat's model" → the orchestrator's own model.
  (2) "Always use a specific model for sub-agents" (`orchestratorFixedSubagentModel` +
  `subagentFixedModel`) → ONE model for every worker, independent of the chat's model and of the
  task's complexity; this is the "big orchestrator, cheap workers" split. (3) "Auto-select by
  complexity" → the per-tier `subagentModel*` mapping. With all three OFF (or a fixed/tier model left
  blank) a spawn pops `SubagentSpawnCard`. Resolution order: remembered per-chat choice → fixed mode
  (when a model is picked) → complexity tiers → orchestrator model → picker. The batch tool
  (`spawn_subagents`) never pauses, so an unresolved model becomes the orchestrator's.

  🔴🔴 **The parallel-spawn silent-failure class — "the 2nd and 3rd sub-agents die with zero output."**
  Symptom: several `spawn_subagent` calls in one turn all launch, the later ones show "Working…" briefly,
  then settle as `failed` with no report, no files changed and no error text. Forensics from SQLite
  (`items`, domain `code_chats`) pinned the signature exactly: a failed sub-agent's row has a **worktree
  stamped**, `updatedAt`/`lastToolRunAt` **set** (so `runTurn` DID reach the update that writes the
  user+assistant pair), **no** `sessionTokensUsed` (not one stream token ever arrived) and **no**
  `unread` (the turn took the auto-restart `return`) — yet `messages: []`. So the turn started, wrote its
  messages, died before streaming, and the transcript was lost. Every write on that path was silent when
  it missed, which is why none of this was debuggable from inside the app. The fixes — do not
  re-introduce any of these:
  - **`updateConversation` re-inserts from `conversationsRef` instead of no-oping** when its target is
    missing from state. `setConversations(prev => prev.map(…))` matched nothing and dropped the write —
    that is the mechanism by which a sub-agent ends up with an empty transcript AND no error text
    (`patchMessage`, the writer for every token and for the final error string, goes through it too).
    Both log loudly now; a self-heal in the console means something removed a live conversation.
  - **`runTurn` has a `catch`, not just a `finally`.** Everything from the `try` down to
    `streamAssistantReply` is unguarded setup (serializeProject, readAttachedFiles, tool assembly,
    `resolveModelContextLength`, the request build, the pre-send compaction). `streamAssistantReply`
    renders its OWN failures into the message, but a throw before it propagated out of `runTurn` — and
    every background caller invokes it as `void runTurn(...)`, so it became an unhandled rejection that
    nothing surfaced. A failed launch must always say WHY, in the transcript.
  - **Every fire-and-forget `runTurn` carries a `.catch()`** (the spawn launch and the auto-restart).
  - **`createWorktree` MERGES the worktree fields onto the live conversation** (state and ref) instead of
    blind-writing a `stamped` snapshot captured before `gitListBranches` + `git worktree add` — hundreds
    of ms during which a concurrent turn's messages can land and be reverted.
  - **The auto-restart judges the transcript after a `setTimeout(0)` yield.** It reads
    `conversationsRef`, which only catches up in the `[conversations]` sync effect; a fast-failing turn
    reaches the `finally` in the same microtask chain, so the ref still held the PRE-turn conversation
    and a turn that *had* written messages was misread as "never launched" — and the retry re-fires with
    `[]` history, which REPLACES messages.
  - **`git worktree add` is serialized** through `queueWorktreeGit` (module-scoped in `useWorktreeOps`,
    so the Code and Create engines share one queue; tested in `src/code/worktreeGitQueue.test.ts`). git
    takes repo-wide locks and does not queue on them — overlapping adds make the loser fail outright, and
    its sub-agent then silently falls back to the main checkout and collides with its siblings.
  - **`useDomainSync`'s `isLocallyHot` reads `runStatusByIdRef`, not `runStatusById` state.** A reconcile
    replaces a conversation with its SQLite row, and the row for a mid-flight turn is stale by
    definition; the state read lagged the spawn by a render — exactly the window a brand-new sub-agent
    lives in.

  🔴🔴 **`SUBAGENT_DIRECTIVE` (`src/code/turn/subagentDirective.ts`) — minimal guidance, never a scary block.**
  Every sub-agent's instructions are prefixed with this directive. It used to be a heavy "🔴 MANDATORY"
  block that declared every task unfinished and demanded a fresh edit no matter what — a band-aid over
  process gaps that are now fixed at the engine level (stuck-loop detector, no auto-respawn, merge-result
  work detection). The heavy framing actively worked against natural completion: a sub-agent that found
  its task genuinely satisfied had no sanctioned way to say so, so it either manufactured an edit or
  looped re-reading files. The current directive is minimal and pins four invariants (unit-tested in
  `subagentDirective.test.ts`): deliver by editing yourself, never restart yourself, honest
  "already satisfied" completion IS allowed (with file + line evidence), and stop when done. Two newer
  paragraphs carry the Orchestrate review loop's contract:
  - **Proof of completion:** a code task must add a NEW test file scoped to the feature (never edit shared
    test files — parallel worktrees conflict on them) and run it; a non-code task must say "no test
    applicable" in its final report. The test is the evidence the orchestrator reviews.
  - **Merging is not the sub-agent's job:** stop and report when done; the engine merges the worktree.
  Do not re-add a "check if it's already implemented" clause that reads as a licence to bail — the honest
  finish above requires the sub-agent to NAME what it verified (file + line), which is the difference
  between evidence and an escape hatch.

  🔴🔴 **"Did the sub-agent actually do anything?" — absence of evidence is NOT evidence of absence.**
  The engine treats a sub-agent that settles `done` having changed NOTHING as a failure and routes it
  into the bounded respawn queue (`useChat`, the auto-resume loop). Getting that check wrong in
  either direction is expensive, and the first version got it wrong: it flagged on
  `checked.filesChanged.length === 0` alone. 🔴 **Merging is now ENGINE-ONLY**: sub-agents are told to
  stop and report (SUBAGENT_DIRECTIVE + the GIT_WORKTREE_HINT sub-agent exception) and the engine merges
  every finished sub-agent's worktree — the settle path's self-merge branch remains only as a fallback
  for a sub-agent that merges anyway. The historical reason: a self-merge **commits, merges, removes the
  worktree folder and nulls `worktreePath`** — after which nothing can ask git what it did, so for a
  self-merged sub-agent an empty file list meant *"we cannot see"*, not *"nothing happened"* — and
  defaulting that to failure sent **finished** work back round the retry loop. Forensics on the stored
  history (`code_chats` in SQLite): **12 of 59 self-merging sub-agents (~20%) left zero inspectable
  evidence**, essentially all of them because their edits went through `run_command` (`sed`,
  `cat > file`, `patch`) instead of `edit_file`/`write_file`, which is the only thing that records
  `fileChanges` on a message. Do not re-simplify this check. The invariants it now holds:
  - **Only flag when we could actually LOOK** — `sub.worktreePath` still set. Gone worktree ⇒ skip.
  - **`mergedFileCount`** (`types.ts`, stamped by `mergeWorktree`) is the durable record that outlives
    the worktree. Captured right AFTER the WIP commit puts every edit on the branch and BEFORE the
    folder is removed, via a merge-base diff (`base...branch`) run in the MAIN checkout — the worktree
    is about to be deleted, and worktrees share the object store. Never move that read later.
  - **`checkSubagent` probes git THREE ways**, because `git diff --name-status HEAD` alone has two
    blind spots that each make real work read as idle: it does **not list untracked files** (a new file
    written via `run_command`) and it **goes silent once the agent commits**. Hence also
    `git status --porcelain` and a `baseBranch...HEAD` diff.
  The genuine no-op is still caught — a sub-agent that truly did nothing has an intact, verifiably
  clean worktree. Related: `SUBAGENT_DIRECTIVE` above is the prompt half of this; this is the mechanism
  half, and per the Kanban-card precedent below, the mechanism is the part that can be relied on.

  🔴 **Sub-agents MAY test, but verification concurrency is capped — `lib/verifyQueue.ts`.**
  Sub-agents are deliberately allowed to run their own type-checks/tests: one that cannot verify cannot
  self-correct, and a sub-agent that hands back broken code costs a full respawn with a fresh,
  contextless model to fix what the original understood. The real problem is never capability, it is
  **simultaneity** — `tsc --noEmit` holds ~0.5–1.5 GB on a project this size and vitest spawns a worker
  per core, so N worktrees verifying at once can exhaust a 16 GB machine while making every one of them
  slower. `handleRunCommand` therefore routes commands matching `isHeavyVerifyCommand` through a
  counting semaphore: **1–3 slots, a quarter of `navigator.hardwareConcurrency`** (8-core/16 GB ⇒ 2).
  It **queues, never refuses**, and tells the model when it waited so a slow type-check doesn't read to
  it as a hang. Same remedy as `queueWorktreeGit`. Two things to preserve:
  - **Release in a `finally`.** A leaked slot permanently lowers the ceiling for the rest of the session.
  - **Package management is excluded FIRST.** The runner patterns match a bare tool name anywhere in the
    string, so `npm install --save-dev vitest` would otherwise be gated as a test run and queue behind
    other agents' suites. `verifyQueue.test.ts` locks this (it caught it, not production).
  Deliberately NOT gated: `npm run tauri build` + release tooling — orchestrator-level work by golden
  rule #10, which should never be racing anything. **No native RAM probe:** `navigator.deviceMemory` is
  Chromium-only (absent in WKWebView, the real runtime) and reading `sysctl`/`/proc/meminfo`/`wmic`
  would mean three platform-specific paths — golden rule #9. Core count is the portable proxy; the
  `sysinfo` crate behind a Tauri command is the clean upgrade, and `verifyQueue` is the only file that
  would change. **The post-merge gate (built):** once every sub-agent's merge has landed, the auto-resume
  effect runs the project's verification ONCE on the parent branch — `npm test` when package.json defines
  one, else `npx tsc --noEmit` when a tsconfig exists, else skipped with a note — through the same
  `verifyQueue` slot, and hands the output to the orchestrator in the auto-resume signal. Per-worktree
  green does not imply merged-green — two sub-agents can each rename a different caller of one function,
  each pass alone, and break together — so the gate is the evidence the orchestrator reviews instead of
  trusting sub-agent prose. Best-effort: a failure to run the gate never blocks the resume.

  🔁 **The review loop — `repair_of`, the repair budget, and test evidence (`useChat` settle path).**
  The orchestrator's post-resume job is to REVIEW evidence, not to redo work: the auto-resume signal
  carries each sub-agent's merge result, its **test files added** line (the settle path filters the merged
  file list through `looksLikeTestFile`, `src/code/turn/testEvidence.ts`), and the post-merge verification
  output. A code task that merged no test is weak evidence of completion — the orchestrator judges whether
  the task genuinely needed none (docs/config) or the sub-agent skipped it. When re-delegating a weak or
  failed task, the orchestrator passes `repair_of: <previous sub-agent id>` to `spawn_subagent`; the
  engine then prepends a **previous-attempt context** (the failed sub-agent's last report + the files it
  changed, built by `src/code/turn/repairContext.ts`, report capped at 3000 chars) so the repair sees what
  was already done instead of starting blind — the fix for the old contextless retry loop. **Repair
  budget:** each task lineage (keyed by the ROOT sub-agent id, stamped as `repairRootId` on the
  conversation) may be repaired at most `MAX_REPAIR_ROUNDS` (2) times; beyond that the engine refuses the
  spawn and the orchestrator must surface the task to the user. **Task templates**
  (`src/code/turn/taskTemplates.ts`, injected into the orchestrator prompt) give the orchestrator
  checklists for recurring feature classes — the .aip API change template names the Rust backend + the
  Create-app agent's docs, the two pieces that historically got skipped — so a sub-agent finishes the
  WHOLE feature, not just the one file it was told to touch.

  🔴 **Kanban card moves are ENGINE-driven, not prompt-driven.** `spawn_subagent` takes an optional
  `card_id`; the engine moves that card to **In Progress** at spawn and to **In Review** once the
  sub-agent settles as `done` (in the auto-resume effect), linked via `subagentCardsRef`. A failed or
  stopped sub-agent leaves its card in In Progress — the honest state. The prompt used to merely *tell*
  the model to call `move_card` at both points and models routinely ignored it, so finished work sat on a
  board that still read as untouched. Prompt compliance is not a mechanism; don't turn this back into one.

  The parent↔child link is persisted on
  the sub-agent conversation (`orchestratorId` / `orchestratorTask` / `orchestratorModel`); the live
  node status/summary/timing live in the engine's in-memory `orchestratorSubagents` registry (keyed by
  the orchestrator's conversation id, re-derived from persisted conversations on load). Status comes
  from the existing `runStatusById` — no new tracking system. The **OrchestratorBar**
  (`OrchestratorBar.tsx`, `.orchestrator-bar`) is ONE translucent glass card pinned to the shell's
  top-right corner: an orchestrator header, a vertical spine of full-width sub-agent nodes beneath it,
  and the selected sub-agent's live transcript at the bottom.
  **🔴 LAYOUT INVARIANT — the transcript is ALWAYS fully in view, and it is enforced by FLEX, never by
  magic numbers.** The card is capped with `max-height: calc(100% - 44px - 14px)` against
  `.code-chat-pane` (which is `position: relative`); inside it the node list is `flex: 0 1 auto;
  min-height: 0` (shrinks and scrolls) and the transcript panel is `flex: 1 1 auto` with a `min-height`
  floor (grows, scrolls internally via `.subagent-thread`). Two fixes are baked in — don't undo either:
  (1) the transcript must NOT get a `vh` max-height. It had `46vh`, which knows nothing about the card's
  44px top offset OR the height of the node rows above it, so with a few sub-agents the panel ran off the
  bottom of the window. (2) the node list must NOT get a fixed pixel `max-height`. An attempt at
  `max-height: 214px; overflow-y: auto` directly on `.orch-subs` cut rows mid-height AND silently
  collapsed the layout from two nodes per row to one, because the scrollbar ate 8px out of a budget that
  was exactly `2×168 + 10 = 346px`. The list is one node per row now precisely so an 8px change can
  never re-break the wrap, and because at 168px every task truncated to "Fix orchestra…" — making
  sub-agents indistinguishable, which is the one thing the panel exists to show.
  Tree edges are **pure CSS** (`.orch-sub-wrap::before` spine + `::after` status-colored elbow anchored
  at `top: calc(50% - 12px)` so it meets the glyph at any row height); the spine's `bottom: -8px` must
  match the list's `gap` or the trunk renders as a dashed ladder. This replaced a measured SVG that ran
  `getBoundingClientRect` over every node inside a `ResizeObserver`.
  Clicking a sub-agent node opens its live transcript
  (`SubAgentTranscript.tsx`, a read-only streaming view — also still mountable in the right drawer's
  **Sub-agent tab**, conditional on `engine.selectedSubagentId`). **🔴 That view MUST call
  `engine.ensureConversationLoaded(subagentId)`**: storage preloads EVERY conversation as a lazy
  stub (`messages: []`), the engine auto-hydrates only the ACTIVE conversation, and a sub-agent
  is never active — so without it a selected sub-agent rendered "This sub-agent hasn't produced anything
  yet." for every sub-agent after a relaunch, including ones that had finished and written files.
  Approval relay is prompt-driven: when `check_subagent` reports a sub-agent is `awaiting`, the
  orchestrator surfaces the question via its own `ask_question`, then relays the answer back with
  `message_subagent`.
  **End-of-session worktree cleanup is SILENT and automatic.** There is NO cleanup popup — the
  engine cleans up after a successful merge without asking the user. After a sub-agent's work is
  merged into the parent branch, the worktree folder and branch are automatically deleted
  (`gitWorktreeRemove` + `gitDeleteBranch`) and the sub-agent node drops from the Orchestrator bar.
  A cleanup effect drains `completedWorktreePathsRef` when the orchestrator's run transitions
  running → done, force-removing any straggler folders + leftover branch refs and pruning the
  registry. It NEVER touches a worktree whose sub-agent is still running or awaiting (the
  orchestrator stays running/awaiting until ALL its sub-agents finish, and the effect double-checks
  the live status per worktree). This clears the ~20 worktrees that accumulate from sub-agents over
  a session without interrupting the user with a prompt.
  🚀🚀 **LAUNCH mode — the TERMINAL orchestrator** (`lib/launchTools.ts`, `lib/launchCommand.ts`,
  `lib/launchStatus.ts`, `code/useLaunchTerminals.ts`, `code/turn/launchHandlers.ts`,
  `code/LaunchPanel.tsx`). Launch is **Orchestrate's sibling**: also a full-tools mode whose whole job is
  delegation, differing only in WHAT it delegates to. Orchestrate spawns in-app sub-agent CONVERSATIONS
  (the Code engine again, in Auto mode). Launch spawns **real coding CLIs in live terminals** — OpenCode,
  Claude Code, or Codex — one per task, each in its own git worktree, and it watches, answers, reviews and
  merges them. Everything else is deliberately the same shape as Orchestrate (one worktree per worker, the
  orchestrator stays on the parent branch, the same scope-never-solve / git-is-your-job doctrine in the
  prompts) so a user who knows one does not have to learn a second mental model.
  - **The layout is a mode, not a third app.** Selecting `launch` on the active chat swaps the Code shell
    from "overlay sidebar + centered chat + right drawer" to **in-screen sidebar | a SMALLER chat | a
    LARGER terminals panel** (`.code-shell--launch`, mirroring `.code-shell--create`'s 3-column grid with
    its own `--code-launch-*` vars and its own persisted chat width). `launchMode` in `CodeSection` is
    `Boolean(launch) && !effectiveCreateMode && engine.mode === 'launch'` — reading it off the
    CONVERSATION is what makes `/launch` and the pill change the layout with no extra wiring, and makes
    leaving Launch put the drawer back. 🔴 The Code-mode layout classes are gated OFF in Launch exactly as
    they are in Create, for the same reason (see the "chat renders behind the sidebar" note on the Create
    classes); Launch owns only its own `--launch-*` classes. `WorkArea` is genuinely UNMOUNTED here (not
    collapsed to width 0 like Code's drawer) because it holds no state a Launch session needs — each
    terminal's xterm lives in the runtime at the app root.
  - **🔴 The chat/terminal divider's limits live in ONE pure module — `code/launchLayout.ts` — and are
    MIRRORED IN CSS.** The chat column may be dragged right until the terminal section reaches a floor
    **equal to the chat's own minimum** (320px): `LAUNCH_MIN_TERM_W = LAUNCH_MIN_CHAT_W`, derived rather
    than written twice, because the owner's rule was "whatever is the min width for the ai chat section is
    what i want the min width of the right terminal section to be". So the ceiling is **window-derived**
    (`launchMaxChatW(shellWidth, sidebarVisible) = shellWidth − sidebar − 320`), not a constant. It used to
    be a flat `LAUNCH_MAX_CHAT_W = 680`, which stopped the drag while the terminals still had ~532px of
    slack on a 1512px window — the cap, not the terminals, was the limiter.
    **Two traps here, both real:**
    (a) The terminal floor exists TWICE — `LAUNCH_MIN_TERM_W` in TS and `--code-launch-terminals-min` in
    `code.css` (the grid track's `minmax`). When CSS was the old independent 420px, the TS clamp would
    permit a width the grid then refused, and the shell **scrolled horizontally** instead — a layout bug
    with no visible cause. `launchLayout.test.ts` reads `code.css` and fails if the two numbers diverge
    (it also pins `--code-launch-sidebar-w`, which the drag geometry subtracts). Never change one alone.
    (b) The stored width is the user's **preference**, floored but not capped; the ceiling is applied at
    render (`effectiveLaunchChatW`), exactly like the drawer's `effectiveRightWidth`. That is what makes
    shrinking the window narrow the chat and widening it restore the chosen width, instead of permanently
    truncating the preference to whatever the window happened to be at load.
    Measuring this in a browser has its own two gotchas: `.code-shell` puts a **180ms transition on
    `grid-template-columns`**, so a synchronous read after setting the var returns a frame of the animation
    (add `.code-shell--launch-resizing`, which the real drag adds, to drop it); and in a **hidden** browser
    pane `requestAnimationFrame` is paused, so an rAF-gated measurement never resolves — read
    synchronously via `getBoundingClientRect`, which forces layout anyway.
  - **🔴 A CODING CLI IS A REPL — this is the mode's central fact and every layer states it.** Claude Code
    and Codex do NOT exit when they finish a task; they go quiet at their input prompt. So "the process is
    alive" says NOTHING about whether the agent is working, and getting this wrong produces the two most
    expensive bugs in a terminal orchestrator: waiting forever for an exit that never comes, or reading
    "still running" as "still working" and never collecting the result. The status vocabulary
    (`TerminalAgentStatus`) is the fix and is spoken by the tool results, the live snapshot, and the cards:
    `starting` / `working` / **`idle` = ITS TURN IS COMPLETE** / `needs-input` / `error-loop` /
    `degenerate` / `exited`.
  - **`deriveTerminalStatus` (`lib/launchStatus.ts`) is a PURE function of an injected `now`**, which is
    what makes the timing cases testable at all (`launchStatus.test.ts`) — reproducing "quiet for six
    seconds while a spinner was mid-frame" against a real CLI is luck. Two INDEPENDENT parked signals,
    either sufficient: (1) **`ptyIdle`**, the platform's own answer (the host samples the PTY's foreground
    process group — authoritative and CLI-agnostic); (2) **`tailAtPrompt`**, a text heuristic on the
    rendered screen. Signal 2 is the fallback precisely because it kept FAILING — OpenCode and Codex draw
    prompt chrome that matched no glyph pattern, so idle was unreachable and those sessions read as
    "working" forever. 🔴 On **Windows** the host reports `'unsupported'` (no `tcgetpgrp`); the caller MUST
    leave `ptyIdle` false there — `'unsupported'` is not idle — and let the text heuristic carry the load.
    A folder-trust dialog also blocks the CLI on a tty read, which looks identical to a prompt, hence
    `blockedOnDialog`.
  - **🔴 HOW `idle` BECAME UNREACHABLE AGAIN — two bugs, one symptom, both found by replaying the user's
    OWN captured bytes.** Report: agents whose screens said "Done… Nothing is pending" and "done 3:07 PM"
    stayed BLUE and "WORKING" for as long as they were left, the orchestrator was told they were still
    working, and the stall nudge typed *"are you still working?"* at agents that had answered minutes
    earlier. Method: pull the session's blob from `blobs/terminal-<id>` (**newline-delimited base64, one
    record per chunk** — a single `Buffer.from(whole,'base64')` stops at the first `=` pad and silently
    returns only the first chunk), replay it through the app's own `HeadlessTerminal`, and ask the real
    functions what they see.
      1. **`tailLooksLikePrompt` tested ONE line and gave up.** It walked up to the first non-empty line
         and answered from that line alone, on the theory that a TUI pads its frame with blanks below the
         input box. Claude Code draws a **border and a footer** under it — the real rendered tail is
         `───` / `❯` / `───` / `⏵⏵ bypass permissions on (shift+tab to cycle) · …` — so the line it tested
         was the footer and it answered false for **every Claude Code agent ever launched**. It now scans
         the tail window (`PROMPT_TAIL_WINDOW`) for a prompt-shaped line. The regexes were always right;
         the loop was not. Those exact rows are now a fixture in `launchStatus.test.ts`.
      2. **`blockedOnDialog` was a one-way LATCH.** A spawn whose CLI boots into a dialog is kept alive
         with it set true; nothing ever set it back. That disables BOTH of `deriveTerminalStatus`'s escape
         routes — the `ptyIdle` signal (`parked = tailAtPrompt || (ptyIdle && !blockedOnDialog)`) *and* the
         15s silence fallback — so with (1) also failing, `idle` was unreachable by construction.
         `readScreenState` now clears it once the task is submitted and no dialog is on screen.
    🔴 The general rule: when a status has N independent paths to a verdict, a bug that disables N−1 of
    them is invisible until the last one breaks — so test that each path can reach the verdict ALONE.
  - **🔴 AN OSCILLATION IS NOT PROGRESS (`noteScreenFrame`) — this was the real one.** The screen-change
    detector compared against the ONE previous frame, so a screen merely cycling between two or three
    frames read as "changed" every time. A parked CLI does exactly that. Replaying the owner's own
    captures: an agent that had printed **"done 4:34 PM"** and was sitting at its `❯` prompt produced
    samples of 0, 15, 0, 0, 0, 16 changed rows — and every one of those 15/16-row "changes" was the
    SAME TEXT shifted up one row and then back down. `getScreen()` reads ABSOLUTE viewport rows, so a
    pure scroll reads as a whole-screen change. Measured across three real sessions: **6, 26 and 41**
    spurious change events while parked, collapsing to **3, 3 and 3** once oscillation is excluded.
    A ring of the recent frames fixes it with no tunable threshold — a working agent produces
    monotonically new frames and never matches; an oscillating parked one always does. 🔴 The general
    rule: a change detector that remembers ONE state cannot tell progress from a cycle. And the
    method — the diagnosis in hand ("finished CLIs never go byte-silent, it's the spinner") was
    plausible, widely-reasoned and WRONG; replaying the actual bytes said scroll, not spinner.
  - **🔴 A SETTLED AGENT IS JUDGED ON THE SCREEN CLOCK ALONE (`quietSince`).** The status machine has
    two clocks — when bytes last arrived, and when the RENDERED SCREEN last changed — and the screen
    one is correct, because a TUI repaints on a timer so bytes never stop. But the screen read is
    debounced, so every fresh chunk made that knowledge stale for ~1.2s and the caller fell back to
    the byte clock. For a PARKED CLI that is a metronome: a spinner frame / footer redraw / cursor
    blink arrives → stale → byte clock → ~0 quiet → WORKING; the read lands, signature identical →
    IDLE; repeat. The owner watched nine finished agents cycle **"5 working 4 done" → "8 working
    1 done" → "9 working" → "6 working 3 done"** within seconds, cards flipping green to blue with
    the "Auto-merged…" note flashing in and out. Once an agent has SETTLED the byte clock is no
    longer consulted: a CLI at its prompt cannot start working on its own, it works only when given
    input, and input changes the screen within one read. The fallback stays for agents that have NOT
    settled, where "we have never read the screen" is real and calling a busy agent finished is the
    expensive mistake. 🔴 One symptom, three reports — the flipping cards, the flashing note, and
    "finished terminals say not finished after a view change" were all this.
  - **🔴 A REFLOW IS OUR OUTPUT, NOT THE AGENT'S (`appResizeAt` + `RESIZE_REDRAW_MS`).** The other half
    of that report. Switching the terminals view, dragging a card or resizing the window resizes the
    PTY, and the CLI redraws its whole frame at the new width — bytes AND genuinely different screen
    text (different wrapping), which is indistinguishable from work. So a view switch reset every
    finished agent to WORKING. `fit()` stamps the moment it actually changes the grid; a screen read
    inside that window records the new signature but does NOT advance the change clock. 🔴 The rule:
    when the app pokes a terminal, the response is not evidence about the agent.
  - **🔴 AUTO-MERGE MUST BE ARMED, NOT MERELY TRANSITION-KEYED** (`AutoMergeInput.armed`). `shouldAutoMerge`
    keys on the transition INTO `idle`, which stops a stationary idle card re-merging every 400ms tick —
    but a status that OSCILLATES re-enters idle over and over, and it does: the quiet clock switches
    sources whenever a repaint makes the debounced screen read stale, so a parked agent flips
    working→idle→working. The user watched "Auto-merged into main when it finished." reappear again and
    again under two terminals — one `git merge` of an already-merged branch per cycle. A merge DISARMS the
    agent and only a SEND re-arms it, because being sent more work is the one way an agent acquires any.
  - **Input fidelity is not optional here.** Every send is `paste()` for CONTENT + `key()` for the
    keypress, never `write(text + '\r')` — see the `terminal_key` / `terminal_paste` section below for the
    bug that cost a real orchestrator app three releases. `answer_terminal_prompt` goes through
    `session.answerPrompt`, which owns the send plan (keypresses only, at most one trailing Enter);
    a menu answer is NOT text.
  - **🔴 THE ORCHESTRATOR HAS FULL CONTROL OF EVERY TERMINAL — say so, loudly, or it will not use it.**
    `send_to_terminal_agent` can type anything a human at that keyboard could, including the CLI's OWN
    slash commands and the menus they open (drive those with `key` up/down/enter). The model does not
    infer this: asked to move a struggling agent from a local model onto a cloud one, it answered
    *"a CLI's model is pinned at launch, so I can't hot-swap"* and closed + relaunched the agent
    instead — **throwing away everything it had learned about the task** to fix something a `/model`
    command would have fixed in place. 🔴 **The premise was false.** `--model` sets the STARTING model
    and nothing more: `GET /v1/models` on the launch server advertises **every** model in the user's
    catalog (`read_model_catalog`, recent-first, plus the live per-launch handles), which is precisely
    so a CLI's own model browser lists them. Both the tool description and the Launch prompt now state
    this outright, together with the general rule — *before telling the user something cannot be done
    mid-flight, ask whether a human at that terminal could do it.* When adding a capability the CLI
    already has, the work is usually in the PROMPT, not the plumbing.
  - **`chatoss launch <cli>` is the launch path, and using the CLI binary directly would be wrong.** The
    host already has `terminalSpawnCodingAgent`, which runs `claude`/`codex` straight off PATH; Launch
    deliberately does not use it. Going through `chatoss launch` is what points each CLI at **the user's
    OWN ChatOSS models** (the local redirect server in `src-tauri/src/launch.rs` writes each CLI's provider
    config + base-URL env). Spawning `claude` directly would run against the user's Anthropic
    subscription — a different account, a different bill, no ChatOSS model selection — and it is also the
    only path that supports OpenCode at all. The cost is that `chatoss` must be installed (Settings →
    Launch → **Install chatoss command**), so the spawn detects an instant death whose output says
    "command not found" and reports exactly that instruction.
  - **🔴 Permission mode: AUTO BY DEFAULT, BYPASS ONLY IF THE USER ASKS** (`LAUNCH_AGENT_PERMISSION =
    'accept-edits'` + `launchAgentPermission(autoApproveAll)`, one source of truth in
    `lib/launchCommand.ts`). An agent must not stall on an EDIT prompt with nobody watching, so it always
    approves its own file edits. It still ASKS before running commands — and that request is the USER'S to
    answer, not the orchestrator's. 🔴 A previous release shipped the full bypass for every agent
    unconditionally, reasoning from the 2026-09-03 postmortem (two agents frozen 46+ minutes on an
    unanswered `rg` approval; one approval costing 21.1 of another agent's 32 minutes; 46% of the
    orchestrator's 112 tool calls spent picker-wrangling). Every one of those numbers is real and none of
    them made it our call: the owner's response on seeing `--dangerously-skip-permissions` on his agents
    was *"i didn't want to bypass permissions, i just wanted the terminals set to auto."* **A command an
    agent runs is the user's risk, so the bypass is a SETTING** — Settings → Launch → "Auto-approve
    everything terminal agents ask", default OFF. With it off, a request surfaces as `needs-input`, the
    wake reaches the orchestrator, and the prompt tells it to put the request to the user with
    `ask_question` (agent + exact command) and relay the decision back into the terminal.
    Flags, each verified against the INSTALLED binary on 2026-09-03 (never from docs — this repo shipped
    codex's removed `--full-auto` and killed every Codex agent at startup): auto = `claude 2.1.259`
    → `--permission-mode acceptEdits`, `codex-cli 0.149.1` → `--sandbox workspace-write --ask-for-approval
    on-request`; bypass = `--dangerously-skip-permissions` / `--dangerously-bypass-approvals-and-sandbox`.
    🔴 **OpenCode gets NO CLI FLAG EITHER WAY** — `opencode 1.18.27 --help` has none, and inventing one
    exits before the TUI starts. Its permissions live in the `permission` block ChatOSS writes into the
    generated opencode config (`opencode_config` in `launch.rs`), verified against opencode 1.18.27's
    published schema. **`bash` is the one key that tracks the setting** (`"ask"` by default, `"allow"` on
    opt-in) — it was unconditionally `"allow"`, which made every opencode agent a silent full bypass. The
    switch reaches Rust through `chatoss launch --auto-approve-all`, a LAUNCHER-level flag consumed by the
    launcher and never forwarded (an unknown flag kills opencode at startup). `launchCommand.test.ts` and
    `launch.rs`'s own tests pin all of this.
  - **The spawn sequence, and why each step exists.** worktree → PTY → **wait for the child to go QUIET** →
    paste the prompt → `key('enter')`. The boot wait is load-bearing: Codex animates a splash for many
    seconds *after* enabling bracketed paste, and a paste into that animation lands nowhere. A worktree
    failure is a SPAWN failure — never a silent downgrade to "they all share the main checkout", which is
    the clobber bug the isolation exists to prevent. Batch spawns are **sequential**, not `Promise.all`:
    concurrent `git worktree add` calls race the index lock, and the failures read as "the 2nd and 3rd
    agents died for no reason" (the same silent-parallel-spawn class recorded for the in-app orchestrator).
  - **ONE prompt is auto-answered: the folder-trust gate** (`TRUST_PROMPT_RE`, and only before the task is
    submitted). Every agent gets a FRESH worktree, so every single spawn hits that dialog — surfacing it
    would turn a batch of five into five identical modal interruptions before any work started. It is safe
    here in a way it would not be in general: the directory is a worktree of the project the user opened
    and asked the agent to work in, so a human already made that decision one level up. **Everything else
    the CLI asks is surfaced, never guessed.**
  - **🔴 THE ENGINE AUTO-MERGES — full Orchestrate parity as of 2026-09-03** (`autoMergeAgent` +
    `AUTO_MERGE_NOTE` in `useLaunchTerminals.ts`). This USED to be the mode's biggest behavioural
    difference: Launch merged nothing for itself, on the theory that a CLI's "I'm done" is a quiet prompt
    rather than a completion the engine can trust. That theory put a model round-trip between every
    finished agent and its branch, and the postmortem priced it — supervision was 46% of the orchestrator's
    tool calls, and an OpenCode agent that finished at the 6-minute mark sat unmerged for **31.6 of its 39
    minutes** because the merge gate kept reading its footer repaints as "still working". Now: on an
    agent's transition **into `idle`** the engine commits its worktree and merges its branch into the
    parent, then writes the outcome to `ref.note`, which `wait_for_terminal_agent` hands back as
    `MERGE OUTCOME:` — so the orchestrator never has to read a transcript to learn what happened.
    - Keyed on the TRANSITION, never the status, or an idle card would re-merge every 400ms.
    - Merges are **serialized process-wide** (`autoMergeChain`): git serializes nothing itself, so two
      agents finishing in one tick would race in the same checkout and the loser just fails — the same
      reason `useWorktreeOps` queues `git worktree add`.
    - It **keeps the worktree** so the agent stays alive and drivable for follow-ups; a later turn's new
      work merges again on its own next idle (which is why the `already merged` refusal now only applies
      once the worktree is gone).
    - `waitFor` holds up to `AUTO_MERGE_GRACE_MS` (30s) for an in-flight merge before returning, so
      "finished" always means "finished AND merged" — returning early would report a merge whose outcome
      had not been written yet.
    - It does NOT judge whether the work is GOOD: a conflict keeps the worktree and says so, and the
      orchestrator resolves it and runs the suite once against the merged batch. An agent that stopped
      mid-edit merges a half-edit — accepted deliberately, exactly as in Orchestrate, because the
      alternative is the round-trip-per-merge being fixed.
    `merge_terminal_agent` survives as the MANUAL path (finishing a resolved conflict, an auto-merge that
    failed, an agent that exited without going idle) and its description now says so. Merging an agent that
    is still `working`/`starting` is still refused.
  - **🔴🔴 THE 2026-09-03 COST POSTMORTEM — read this before touching Launch's monitoring.** Eight agents,
    51 minutes, an entire Ollama-cloud quota. The evidence trail (reproducible: `chatoss.db`
    `terminal_sessions` holds the exact spawn argv, `blobs/terminal-<id>` holds base64 PTY chunks you can
    replay through `lib/headlessTerminal.ts`, and `~/.ollama/logs/server.log` has per-request GIN lines)
    showed **3,346 model requests in 51 minutes — 95% of that whole day's traffic**. Root causes and their
    fixes, all of which are now load-bearing:
    - **The orchestrator was babysitting.** `wait_for_terminal_agent` attached a 4,000-char screen to
      EVERY return (21 calls that session), and `read_terminal_agent` was reached for by reflex. Both are
      now budgeted: the wait attaches 1,200 chars for a BLOCKED/BROKEN agent (you cannot answer blind) and
      500 for a finished one, and `read_terminal_agent`'s description names the only three cases it is
      for (the user asked, an agent is blocked, an agent looks broken). 🔴 Do not "helpfully" restore a
      bigger default — re-reading a delegated transcript is the mode's most expensive mistake.
    - **Launch had NO pending-work gate.** The orchestrator guard was keyed on `isOrchestrateMode`, so a
      Launch orchestrator could do the work itself. `LAUNCH_ALLOWED_TOOLS` + the same
      `orchestratorCallAllowedWhilePending` + a first-action gate now apply in Launch too
      (`useChat.ts`); read-only investigation and git plumbing stay open, mutating work is held while
      agents run.
    - **176 real approval dialogs were invisible.** See the picker-detection note below.
    - **Fatal errors could not reach `error-loop`, and a benign one could.** `AGENT_ERROR_PATTERNS` missed
      `400 Bad Request` / `prompt too long` / `exceeded context window` / `Reconnecting n/5` outright,
      while the boot warning every `chatoss-l-*` model prints (`Model metadata for … not found`) DID
      match `model .* not found`. Both directions are fixed and pinned with the real strings;
      `detectContextOverflow` is a separate narrow predicate that drives a one-shot **esc → `/compact`**
      recovery (esc first: a reconnect spinner owns the input line and swallows a `/compact` typed under
      it).
    - **The proxy made a fatal error look retryable.** All six upstream call sites in `launch.rs`
      hardcoded HTTP 502, so Codex's real `400 prompt too long` arrived as a transient 502 and it re-sent
      a 1,049,269-token prompt ~71 times (12/min, no backoff — visible as 400s in the Ollama log). Status
      codes are now forwarded, a context-overflow detail is forced to 400, and `/v1/models` plus the
      generated CLI configs carry a real context window so a CLI can compact before it overflows.
    - **No CLI could see its own token use.** The OpenAI→Anthropic translator emitted
      `usage.input_tokens: 0` in `message_start` and only `output_tokens` in the final `message_delta`, so
      every Claude Code usage record and all 405 Codex `token_count` events read zero. Input + cached
      counts are now forwarded, and `stream_options.include_usage` is injected on streaming requests that
      omit it.
    - **Worktrees leaked.** `disposeConversation` killed the PTY and walked away; `retireWorktree` now
      commits the work, removes the FOLDER, and keeps the BRANCH unless it merged (deliberately not
      `rollbackWorktree`, which also deletes the branch — the two have opposite jobs).
  - **🔴 Picker detection: judge the RENDERED SCREEN, and never let an unparsed dialog read as `idle`**
    (`lib/terminalPromptDetect.ts`). Claude Code 2.x's tool-permission dialog was invisible to
    `detectPrompt` for three independent reasons — the row-glyph class lacked `↓`/`↑` (its
    more-options scroll indicators) and box borders, it required 2+ **consecutive** numbered rows (a
    wrapped option label sits between them), and its 8-line window was pushed off the dialog by Claude
    Code's own todo footer. Because `awaitingAnswer` derives from `detectPrompt`, a miss became
    `idle` = "turn complete": measured at **95 and 81 real approval screens on two agents, 0 detected**.
    Fixed by widening all three, plus `screenShowsApprovalRequest` — a conservative "an approval is up
    that I could not parse" predicate that the runtime maps to `needs-input`. Verified by replaying the
    captured bytes: **176/176 frames now classify as blocked, 71 fully parsed into options.** 🔴 When you
    change this file, replay real bytes; hand-typed fixtures do not have the wrap, the box borders, or
    the trailing footer that broke it.
  - **🔴 Quiet means the SCREEN stopped changing, not that bytes stopped arriving**
    (`lastScreenChangeAt` / `lastScreenReadAt` in `useLaunchTerminals.ts`, `TerminalStatusInput.
    lastScreenChangeAt`). A TUI repaints on a timer, so byte arrival can never end a turn — OpenCode's
    ~10s footer redraw kept a finished agent inside `TURN_IDLE_MS` forever, which is what deadlocked the
    merge gate. Identical repaints no longer move the clock; a spinner (whose text changes) still does.
    🔴 The screen read is DEBOUNCED, so `lastScreenChangeAt` is stale while output is still flowing —
    `screenKnowledgeCurrent` (read-at >= last-output-at) decides whether it may be trusted, and falls
    back to `lastOutputAt` when it may not. Trusting a stale screen would read a BUSY agent as finished,
    which is the worst failure this module can produce.
  - **🔴 THE WAKE — a terminal agent that stops must reach the chat** (the `launch?.revision` effect in
    `useChat.ts`). A CLI settles on its own schedule, minutes after the orchestrator's turn ended, so
    without this an agent that finished sits merged-never and — worse — an agent BLOCKED on a question
    sits blocked forever, because the only thing that could answer it is a turn nobody started. On a
    transition into any settled state, one user turn is injected describing what happened; the
    orchestrator then escalates a genuine question to the user with its own `ask_question` or answers a
    mechanical one itself. Fired **at most once per (agent, settled state, question)** — without the
    question in the key an agent's second question would never wake the chat, and without the key at all
    the effect re-fires every status tick, which is an infinite (and expensive) turn loop. It never races a
    live turn (injecting would clobber the user's in-flight message — the bug documented on the
    orchestrator auto-resume), **and it does not consume the keys while one is running**: it simply
    returns, and re-runs when the turn ends (`runStatusById` is a dep), so a settle the orchestrator did
    not handle mid-turn still wakes it, with fresh state. It skips agents that are `merged` and agents
    that `exited` with a null exit code (killed by close/merge/dispose on the orchestrator's behalf) —
    neither needs a turn. See review-pass item 2 below for the lost-wake bug this replaced.
  - **The live snapshot beats a tool call.** `useLaunchTerminals.snapshot(conversationId)` is folded in as
    the LAST piece of the system prompt each turn (`launchSnapshot` in `buildCodeSystemContent`): every
    agent's status, directory, branch, last line, and any pending question. The prompts tell the model to
    read it first. 🔴 It is priced by the token gauge too — the gauge must estimate the SAME system content
    the request builds (the omission class that once left tool definitions uncounted), which is why
    `launch?.revision` is in the gauge memo's dep array.
  - **Status is published on a TICKER, not per output chunk.** Status is partly a function of TIME (quiet
    for N seconds), and there is no event when output *stops*. One shared interval re-derives every agent's
    status, publishes only on a change, and drains the `waitFor` waiters — one timer for all agents, never
    one per agent. 🔴 Every per-chunk listener writes to **refs**: a working CLI redraws its spinner ~10×/s
    times N agents, and a `setState` per chunk would re-render the Code section at that rate.
  - **Each agent owns its own xterm, created once and never recreated** — the same design (and the same
    reason) as `useCodeSession`'s single terminal: the xterm lives in an off-screen holder with a REAL size,
    output writes into it whether or not anything is on screen, and a card `attach`es by RE-PARENTING the
    mount element. Raw PTY bytes are not replayable state. The one moment replay IS correct is right after
    the xterm is created, to catch the spawn's first frames. `<TerminalCard>` attaches in
    **`useLayoutEffect`** (a plain `useEffect` paints an empty box first, and can leave the xterm parked
    off-screen) and re-fits from a `ResizeObserver` — a `resize` listener alone would miss every in-app
    cause (a view switch, a drag, the chat column widening). 🔴 Both effects key on the runtime's STABLE
    callbacks (`launch.attach` / `launch.fit`), never on the `launch` object — that object is a memo
    rebuilt on every status revision (review-pass item 3). The xterm also **outlives the PTY**: `teardown`
    kills the session and drops its listeners but keeps the screen, and only `disposeDom` (reap, dismiss,
    chat deleted, hook unmount) destroys it — a merged or closed agent's last frame is its report. The
    user can type straight into any terminal; raw `write` is correct THERE because a real keystroke
    already arrives one read at a time.
  - **🔴 THE OPENCODE "BANNER AND NOTHING ELSE" BUG WAS A BUNDLER DEFECT, NOT A TERMINAL BUG
    (v1.15.3, `build.target` in vite.config.ts + `scripts/check-bundle.mjs`).** Three releases of
    terminal fixes (v1.15.0–v1.15.2) were aimed at the wrong layer, so the method matters as much as
    the fix. xterm.js 6 declares `enum ModeReportType` inline inside `requestMode()` as
    `let r; (…)(r ||= {})`. Vite's default production target (`modules` → es2020/safari14) makes
    esbuild LOWER the ES2021 `||=` to `r || (r = {})`, and esbuild's minifier then treats `let r` as a
    write-only dead store: it drops the declaration and replaces the read with `void 0`, emitting
    `(void 0 || (r = {}))` — an assignment to an UNDECLARED identifier, which throws
    `ReferenceError: Can't find variable: r` in strict-mode ESM. That is the FIRST statement of the
    handler for every DECRQM query (`CSI ? Ps $ p`). The exception escapes xterm's write loop, the
    completion callback never fires, and the write queue is wedged for the life of that terminal —
    every later byte is queued behind it. OpenCode is the only supported CLI that sends DECRQM at
    startup (chunk 2 of its boot: `?1016$p ?2027$p ?2031$p ?2004$p ?2026$p`), so only OpenCode ever
    showed the `chatoss: launching …` banner and nothing else — in BOTH the Launch card and the
    headless mirror (same bundle, same defect), in production ONLY (dev serves ESM unlowered), and in
    the built-in Code terminal too. The fix is `build.target: 'es2022'` so nothing is lowered;
    `scripts/check-bundle.mjs` (plain Node, cross-platform) fails `npm run build` if the broken shape
    ever comes back. The two hardening entries below (in-viewport parking, watchdog liveness) are
    still correct and still shipped, but they were NOT the cause of this symptom — read them as
    "also true", not as the diagnosis.
    🔴 The method that finally found it, for next time: a dev-only probe (`VITE_PTY_PROBE=1`) that
    runs INSIDE the app, reports through a spare PTY (`/bin/sh -c 'printf %s "$1" > /tmp/…'` — webview
    console.log never reaches `tauri dev`, and writeFile is project-confined), and was **baked into a
    production build** (`VITE_PTY_PROBE=1 npm run tauri build -- --no-bundle`) once the dev build
    passed everything. Dev and prod are different programs; a bug that only reproduces in one must be
    measured in that one. Then bisect the byte sequence with `window.addEventListener('error')`
    armed — the ReferenceError was one line away the whole time.
  - **🔴 THE PAINT WATCHDOG MUST NEVER JUDGE A TERMINAL THAT COULD NOT PAINT (v1.15.2).** macOS
    suspends `requestAnimationFrame` for a window that is merely NOT FRONTMOST — and
    `document.hidden` stays **false** there, because the window is occluded, not hidden. xterm paints
    only from an animation frame, so a perfectly healthy card then reads `painted=0` against a full
    buffer. Measured live inside the running app: a terminal read `painted=0, buffer=10` while its
    buffer held OpenCode's whole TUI, and it painted correctly the instant the window came forward,
    with no repair at all. Judging the rows there ran the ladder down to `rebuild` every couple of
    seconds for as long as the window stayed in the background, and **every rebuild resets the card to
    its replayed backlog** — which is a Launch card sitting on its `chatoss: launching …` banner
    while the CLI behind it works perfectly. `makeFrameLiveness()` in terminalPaintDom.ts schedules
    one frame per tick and reports whether the PREVIOUS one ran; both watchdogs skip the check (and
    reset the ladder) whenever it says frames are not running. A host with no `requestAnimationFrame`
    at all never claims the paint is judgeable. 🔴 The general rule: an observer that can only see a
    SYMPTOM of not-yet-painted must prove the renderer had a chance to run before it acts, because
    this repair is destructive.
  - **🔴 THE `rebuild` RUNG MUST NEVER LEAVE A CARD WITH LESS THAN IT HAD — and it could.** Reported:
    a card that was painting its TUI went black while the user resized cards and switched terminal
    views, and STAYED black while its siblings kept painting. `rebuildXterm` disposes the terminal
    FIRST and replays `session.getOutput()` into a new one, so an empty backlog swaps a working card
    for a blank one **permanently**: `paintIsStale` answers false on an empty buffer, so the watchdog
    never fires again, and the ladder was already exhausted. `rebuildWouldBlank(backlog, oldRows)`
    (pure, in terminalPaint.ts) now refuses that swap — a stale frame is bad, a blank card that can
    never recover is worse. 🔴 Generalise it: **a destructive repair must compare what it is about to
    produce against what it is about to destroy**, not just verify that the thing it is replacing
    looks broken.
  - **🔴 A RESIZE AND A ZERO-SIZED MOUNT ARE NOT STALENESS.** The two other halves of that report.
    The renderer keeps one row element per row and legitimately still describes the OLD grid until
    its next paint lands, so a check taken across a `fit()` that changed `term.rows` reads stale
    through no fault of the terminal — and a user dragging cards produces exactly the two consecutive
    stale reads the ladder acts on. `fit()` therefore resets that card's paint-watch streak whenever
    the grid changed shape. Likewise, switching the terminals view (grid ⇄ split ⇄ list) puts a mount
    through frames where it measures 0×0; `checkPaint` skips and resets there, for the same reason it
    skips when animation frames are not running — **nothing has painted because nothing COULD.**
  - **🔴 SIDEWAYS SCROLLING MUST REACH THE COLUMN STRIP, EVEN OVER A TERMINAL.** An xterm owns the
    wheel — it listens on its own viewport and `preventDefault()`s to drive its scrollback — so in
    Columns view a trackpad swipe over a card did nothing and the user had to find a gap between
    cards to scroll the panel they were looking at. `LaunchPanel` takes the HORIZONTAL half on the
    grid in the **capture** phase (bubbling is too late: xterm has already preventDefaulted) and
    applies it to `scrollLeft`. Safe to take, because a terminal has nothing to scroll sideways.
    VERTICAL is deliberately left alone — that IS the scrollback, and stealing it would break reading
    an agent's output. Shift+wheel counts as horizontal (a mouse has no X axis), and when the strip
    cannot scroll the event passes through untouched rather than being eaten.
  - **🔴 NEVER PARK A TERMINAL'S XTERM OUTSIDE THE VIEWPORT (v1.15.1).** Both Launch's cards and the
    built-in Code terminal keep their xterm in a holder between attaches. That holder used to be at
    `left:-10000px` — entirely outside the viewport — which makes xterm's `RenderService`
    IntersectionObserver report "not intersecting" and set `_isPaused`. A paused renderer paints
    NOTHING: every write only sets `_needsFullRefresh`, and the un-pause recovery is a SINGLE
    `refreshRows` after which `_needsFullRefresh` is cleared unconditionally — so if that one refresh
    lands while the CLI is inside a DEC-2026 synchronized-output frame it is swallowed and never
    retried. A CLI that then touches only a cell or two per frame (OpenCode's spinner) never triggers
    a repaint broad enough to fix itself, so the terminal stays frozen on the last thing painted
    BEFORE it was parked — the `chatoss: launching …` banner — forever, while its buffer holds the
    real TUI. The holder is now parked INSIDE the viewport at `opacity:0;z-index:-1;pointer-events:none`
    with real width/height: invisible to the user, and intersecting for the observer (IntersectionObserver
    v1 is purely geometric — opacity, visibility and occlusion do not affect it). The built-in terminal
    also runs the paint watchdog now (`refresh` → `ungate`; no rebuild, because its scrollback is the
    user's own shell history and is not reconstructible).
  - **🔴 `chatoss launch` must NOT set `NO_COLOR` (v1.15.1).** It did, unconditionally, from the very
    first commit and with no stated reason — which is why every coding CLI rendered as flat white text
    inside ChatOSS while the same command in Terminal.app came out in colour. Nothing depends on
    colourless output: every heuristic (prompt detection, trust matching, task verification, the
    degenerate detector) reads the RENDERED screen out of a terminal emulator, which turns SGR into
    cell attributes and returns plain text either way. Both terminal themes now also define the full
    16-colour ANSI palette — xterm.js's built-in one is tuned for a dark background, and light is this
    app's default, so its yellow and cyan were unreadable on white.
  - **🔴 Decode a PTY stream with ONE STREAMING `TextDecoder` per session (v1.15.1).** A tty read
    boundary falls at an arbitrary byte offset (macOS hands out ≤1024 bytes per read), so a multi-byte
    UTF-8 character is regularly split across chunks. Rust base64-encodes each read precisely so the
    transport cannot corrupt that — and `base64ToString` then threw it away again with a fresh,
    non-streaming `new TextDecoder()` per chunk, turning the leading half of a split character into
    U+FFFD and dropping it. Coding CLIs draw their whole UI out of box-drawing and block glyphs, so
    the damage lands exactly on the parts that matter. `makeChunkDecoder()` in terminalApi.ts is the
    per-feed decoder; `decodeWholeStream()` is for a complete replayed history, where a one-shot
    decode IS correct.
  - **🔴 THE FOLDER-TRUST GATE: detect the CURSOR-SELECTED form, and never guess the option
    (v1.15.1, `lib/launchTrust.ts` + `detectPrompt`'s `select` kind).** Claude Code 2.1.x asks with an
    unnumbered arrow-key list — no digits, no `[y/N]`, no `proceed?` — so `detectPrompt` returned
    **null** and the app never knew a gate was standing. `waitForBoot` then called boot done and
    `submitTask` pasted the task and pressed Enter into that dialog, whose default row is
    **"No, exit"** — so Claude Code quit cleanly on every single spawn and the app reported "exited
    before its task could be submitted". Two rules now: (1) the gate is judged against the WHOLE
    screen, because Claude Code puts its question six lines above the options with a "Security guide"
    link in between (the old three-line window read the words `Security guide` and matched nothing);
    (2) **if no option is positively affirmative, DO NOT ANSWER** — the old `?? 0` fallback pressed
    "No, exit". A gate that cannot be answered is surfaced with a reason instead. Gated on
    Settings → Launch → "Always trust the agent's worktree" (default on).
  - **🔴 A dialog standing on screen is NOT "booted", and a live agent blocked on one is NOT killed
    (v1.15.1).** `waitForBoot` used to return ok with a question on screen and let the task be pasted
    into it; and on the boot deadline it returned an error saying "its terminal is still open — check
    what it is showing" while the caller killed the terminal two lines later. Now: a standing prompt
    keeps boot waiting (and returns as soon as it settles, rather than burning the full 45s × N
    agents), and a CLI that is ALIVE and merely waiting is KEPT and handed back to the orchestrator
    with its id and instructions to read + answer it. `spawnSummary` includes the id for failed
    outcomes for exactly this reason — the orchestrator cannot answer an agent whose id it was never
    told.
  - **🔴 EVERY TASK IS DELEGATED — not only the ones that change code.** Both orchestration modes'
    delegation rules were scoped to CODE CHANGES, and both tool gates judge MUTATION on purpose
    (read-only investigation has to stay open, because naming the right files in a brief is the
    highest-value thing an orchestrator does). The consequence: a task with no mutation in it passed
    every rule and every gate. Asked in Launch mode to review a pull request, the orchestrator ran
    `gh pr view`, `gh pr diff`, ~12 reads and `gh pr checks`, wrote the review itself and spawned
    NOTHING — 16 tool calls, zero agents. Its own postmortem named all four mechanisms: the rule
    "only constrains code changes" so a read-only task "fell outside it"; the scoping pass is granted
    with no bound, so "each tool call felt like the next bounded step, the sum was the complete
    review"; "don't spawn thin agents" was read as licence to spawn zero; and the turn-shape's SPAWN
    step was read as applying to implementation only. All four are now closed in `projectContext.ts`
    for BOTH modes: a PR review / investigation / audit / "how does X work?" is named as a delegated
    task, one task spawns one agent, and the scoping pass has a stated bright line — **scoping
    produces FILE NAMES, not conclusions.**
  - **🔴 …and the SCOPING BUDGET is the tripwire behind it** (`isScopingCall` / `scopingBudgetSpent`,
    `SCOPING_CALL_BUDGET = 10`, `turn/orchestratorGuard.ts`). Prompts alone did not fail here by
    accident — there was nothing to fail against. The budget counts an un-delegated orchestrator's own
    investigation calls (read/search/list/file_info + read-only shell; `agents_index` /
    `read_agents_section` are free, because reading the repo's rules is not investigating the task)
    and cuts them off until it spawns. It lifts the moment anything is delegated — after that, reading
    is how it reviews the evidence. 🔴 Judged with `isCommandBlockedWhilePending`, NOT
    `isOrchestratorMutatingCall`: the latter whitelists all git/gh (branch setup is the orchestrator's
    own job) and would bill `git commit` as investigation while letting `gh pr view` — the call the
    incident opened with — through. Tune the budget DOWN, never up: tripping early costs one
    less-precise prompt, tripping late costs the user the orchestrator's whole context.
  - **🔴 THE SPAWN SETUP CARD — ONE AGENT PER CARD, shown in turn (`pane/TerminalSpawnCard.tsx`,
    `askTerminalAgentSetup`).** With "Ask every time", each agent gets its own card carrying its
    name, its **FULL task**, and its own coding CLI + model + effort — pre-filled with exactly what
    that agent would have run anyway (the tier's model + effort, and the CLI the orchestrator
    suggested). It is the Launch twin of Orchestrate's `SubagentSpawnCard`, deliberately the same
    controls and the same escape hatch: **"use this CLI + model + effort for the rest of this
    conversation's terminal agents"** answers every remaining agent in the batch AND every later
    spawn in the chat (`rememberedTerminalSetup` / `rememberTerminalSetup`, a per-conversation ref
    exactly like `subagentModelPrefRef`). That checkbox is what makes serial asking tolerable for a
    batch of eight — without it, do not make the pause serial.
    🔴 **The FOUR shapes this replaced, and why each failed.** (a) N serial pickers that asked only
    "which CLI?": the user re-answered the same question five times and could not set a model.
    (b) ONE pick-once question: it cannot express "OpenCode for the investigation, Claude Code for
    the refactor", which is the entire point of the setting. (c) ONE question with a free-text
    grammar parsed by hand: undiscoverable, and a reasonable answer that named no agent —
    *"OpenCode for whatever is the simplest, Claude Code for the rest"* — failed to parse and
    cancelled the batch. (d) ONE card holding EVERY agent as a row: it buried the controls in a
    scroll box and, fatally, squeezed each task to one truncated line to make room — **so it asked
    which model to use without showing what it was for.** The task text IS the input to the
    decision; that is why one agent per card, and why the prompt is rendered verbatim in a
    scrollable box and NEVER clamped (no `-webkit-line-clamp`, no ellipsis).
    🔴 **The card answers with DATA** (keyed by SPEC INDEX, never by name — two agents in a batch
    may share one), so nothing is parsed and nothing can be misread. The answer is still validated:
    an unrecognised CLI CANCELS, it never falls back to a default (the `?? 0` class).
    🔴 **Every decision is made BEFORE the first spawn, never interleaved.** `resolveBatchSetup`
    collects all of them, then `spawnAll` uses each verbatim — it must not re-derive the
    model/effort afterwards, or every model the user picked is silently discarded and the agent runs
    on the Settings tier anyway. Answering card 1 must not START agent 1 either: a spawn is a
    worktree checkout plus a CLI boot, so interleaving would park the user in front of card 2 while
    agent 1 booted, and Cancel would mean something different depending on how far they got.
    **Cancel means nothing started, always** — including the agents already configured.
    A better card must never become a MORE FREQUENT one: it appears exactly where the old ask did —
    only when the setting is "Ask every time", never with a concrete default. A spec that cannot
    launch at all (bad `cli`, no `prompt`) gets no card: never spend one of the user's decisions on
    an agent that is about to be rejected.
  - **🔴 "Ask every time" BEATS an explicit `cli` from the model (v1.15.1).** `resolveCli` used to
    return early on any recognised `cli` the model passed, which silently overrode a standing user
    instruction — it launched Claude Code for a user who had chosen "ask every time" (and had never
    logged into it). The model's choice is now offered as a SUGGESTION in the picker; with a concrete
    default set, the model naming a CLI is still honoured without a prompt.
  - **🔴 A CARD CAN STOP PAINTING WHILE ITS BUFFER KEEPS FILLING — the paint watchdog
    (`lib/terminalPaint.ts` + `lib/terminalPaintDom.ts`, v1.15.0).** An xterm has two states that can
    disagree: the buffer (updated synchronously by `write`) and the painted DOM. xterm's `RenderService`
    drops a paint request, with no retry, in three separate cases — verified in the shipped
    `@xterm/xterm` 6.0.0 bundle:
    1. **`_isPaused`** — an `IntersectionObserver` sets it whenever the terminal is outside the viewport,
       which is exactly where Launch parks every agent's xterm between attaches (`left:-10000px`). Writes
       while paused only set `_needsFullRefresh`.
    2. **`decPrivateModes.synchronizedOutput` (DEC mode 2026)** — inside a `?2026h`/`?2026l` frame,
       `refreshRows` BUFFERS the row range instead of rendering it. Those rows paint only if some LATER
       refresh happens to land outside a sync block.
    3. **`_renderDebouncer._animationFrame`** — one frame in flight makes every further refresh a no-op.
       If that callback never runs (an occluded or suspended WKWebView stops running animation frames)
       the renderer is dead permanently, and **`term.refresh()` cannot revive it** — it goes through the
       same debouncer. This was reproduced by replaying a real capture: buffer full, DOM blank, refresh
       powerless.
    The un-pause recovery is also lossy: `_handleIntersectionChange` issues one `refreshRows` and then
    clears `_needsFullRefresh` unconditionally, so a recovery swallowed by gate 2 is spent, not retried.
    **Why this only ever bit OpenCode**, measured across five real captures of the three CLIs:
    claude-code renders in the NORMAL buffer and never uses DEC 2026 at all; codex is normal-buffer and
    uses DEC 2026 constantly (115 frames in one capture) but also writes constantly, so a swallowed paint
    is flushed by the next frame milliseconds later; **opencode uses the ALTERNATE buffer (`?1049h`, and
    never leaves it), wraps every frame in DEC 2026, and then goes silent for MINUTES waiting on the
    model.** A swallowed paint is invisible for the first two and permanent for the third — there is no
    next write to flush it. The user saw a card showing only `chatoss: launching …` for twenty minutes
    (that banner is `chatoss launch`'s own stdout, so it sits in the NORMAL buffer, painted before
    OpenCode ever switched to the alternate one) while OpenCode's own log recorded a 94-step
    investigation running to completion in that terminal. **A card frozen on the banner is therefore a
    RENDER bug, not a feed bug — check `blobs/terminal-<id>` before suspecting the PTY.** The fix: while
    a card is attached it compares, once a second, the painted rows against its own buffer rows (the same
    viewport read two ways — self-consistency, not a second source), and on two consecutive
    disagreements walks a ladder — `refresh` → `ungate` (clear the three gates by hand; the only rung
    that can fix a stuck animation frame) → `rebuild` (dispose and replay `session.getOutput()`, which
    cannot fail for any reason internal to the old terminal). A healthy read resets the ladder; the
    ladder ends rather than rebuilding in a loop. 🔴 `rebuildXterm` must carry the terminal's MODES into
    the replay: the retained output is only the last ~64KB and `?1049h` is sent once at boot, so
    replaying the tail alone paints an alternate-screen frame into the NORMAL buffer (measured — the
    frozen session's retained tail no longer contained it). 🔴 `attach` also schedules its fit on a TIMER
    as well as an animation frame: putting it on rAF alone meant the same dead-frames condition skipped
    the PTY resize too, so the CLI kept drawing at the spawn grid inside a card-sized box.
  - **The panel's three views** (`LaunchPanel.tsx` + `.css`), modelled on the Term Coder `.aip` app:
    **squares** (auto-fill grid, the default), **columns** (full-height, scrolls sideways, drag the right
    edge → `--term-w`), **rows** (full-width, scrolls down, drag the bottom edge → `--term-h`). Only the
    handle matching the current view is live, and the drag is ONE delegated `pointerdown` on the grid
    rather than a listener per card (cards come and go constantly). The card does NOT receive the current
    view: the grid class owns the layout and the delegated guard owns the axis check — passing it down
    would be a second copy of that decision, free to disagree.
  - **🔴 EVERY terminal agent carries an explicit reasoning effort (2026-09-22) — and it is the user's
    Settings → Agents → "Default effort level" unless something more specific chose another.** Order:
    the setup card's choice → the complexity tier's effort (only with that tier's MODEL — the pair
    travels together) → **the Settings default** (`resolveTerminalModelEffort`,
    `LaunchToolContext.launchDefaultEffort`). Before this, the explicit-model and chat-model paths
    passed NO `--effort` and relied on the server's model→effort map — which is built ONLY from the
    Settings → Launch tiers, so with "Always use this chat's model" on (the owner's config) not one
    agent ever got the owner's Max default. Orchestrate's sub-agents already fell back to the Settings
    default (their conversation has no thinkLevel), so this is also parity.
    **Wrapped flavors:** `chatoss launch --effort` registers a per-launch handle and the local server
    injects the provider's reasoning parameter per request (`apply_reasoning_effort` in `launch.rs`).
    `launch-effort.json` is keyed by MODEL (the server is shared by every `chatoss launch`, including
    hand-typed ones) and now also carries the Settings default under **`"*"`** (`DEFAULT_EFFORT_KEY` /
    `LAUNCH_DEFAULT_EFFORT_KEY`), so a hand-typed launch or a lost per-launch handle falls back to it
    instead of to no reasoning at all. A model on several tiers keeps the HIGHEST tier's effort.
    🔴 **Ollama's field is `reasoning_effort`, NOT `think` — `think` was INERT for as long as this
    existed.** `think` is the NATIVE `/api/chat` field; this server calls Ollama's OpenAI-compatible
    `/v1/chat/completions`, which silently ignores it. Verified on Ollama 0.34.1: `/api/chat` rejects
    `think:"bogus"` before the model lookup, `/v1` does not notice it, and `/v1` validates
    `reasoning_effort` ("minimal, low, medium, high, xhigh, ultra, max, or none"); a live request with
    `reasoning_effort:"none"` returned 0 reasoning chars, `"low"` returned 116, and `think:false` on
    `/v1` still reasoned. So no Ollama-backed agent (local or `:cloud`) had ever received its effort.
    `cloud` keeps `reasoning: { effort }` (what `lib/cloud.ts` sends). `custom` providers and the
    Anthropic wire are still SKIPPED (shapes vary per vendor).
    🔴 **The retry ladder now exists** (`send_openai_upstream`): when an upstream refuses the reasoning
    field WE injected (a non-thinking model's "does not support thinking", an older Ollama without
    "max") with a 400/422 whose detail mentions reasoning/think/effort, the request is re-sent ONCE
    without it and the model is remembered for the session (`reasoning_refused_models`) — which is
    what makes applying a default to every agent safe. Never overwrites a reasoning field the CLI set.
    **Direct flavors** have no wrapper, so the effort goes through the CLI's OWN flag
    (`directEffortFlags`, verified against the installed binaries 2026-09-22): Claude Code 2.1.272
    `--effort <low|medium|high|xhigh|max>` (clamps a level the model/org cannot take; an unknown value
    only warns); codex-cli 0.153.4 `-c model_reasoning_effort="…"` with **Max → `xhigh`** — codex does
    NOT validate the value, its built-in catalog lists low/medium/high/xhigh for every model but `max`
    for only some, and its default model's default is `low`. OpenCode 1.18.32 has no effort flag, so
    `launchCliCarriesEffort('opencode-direct')` is false and the card hides the control there.
  - **Settings.** The orchestrator knobs moved out of the Agents tab into their own **Orchestrator** tab,
    and the **Launch** tab gained the same three choices for terminal agents plus a default-CLI picker
    (`'ask'` = pause and let the user choose). 🔴 Both tabs render from ONE component
    (`renderDelegationModelFields`) parameterized by which keys it writes and how a per-tier EFFORT is
    applied and described (in-app sub-agents run it on the engine; terminal agents carry it per launch
    and the launch server applies it). They were about to be copy-pasted, which is the bug class recorded for the chat-props bundles
    ("one mistake, six identical bugs"). The keys are deliberately SEPARATE from the orchestrator ones
    (`launchAlwaysDefaultModel` / `launchAutoSelectModels` / `launchModel{Low,Medium,High}` /
    `launchDefaultCli`): a user routinely wants a big local model for in-app sub-agents and a fast cloud
    one for CLIs, and folding them together would make one tab silently rewrite the other's behaviour.
  - **Tests:** `lib/launchTools.test.ts` (schemas + the CLI vocabulary, incl. that every `cli` enum value
    round-trips through `normalizeLaunchCli` — Term Coder shipped a dropdown listing tools its launcher did
    not know), `lib/launchSubmit.test.ts` (the submit-verification needle + `raceAbort`, driven by the real
    parked/received screen shapes captured from live CLIs), `lib/launchCommand.test.ts` (the argv, the per-CLI flags, git-legal branch names),
    `lib/launchStatus.test.ts` (the state machine + the narrowness of the error patterns: a compile error
    or a failing test is the agent DOING ITS JOB and must not be matched),
    `code/turn/launchHandlers.test.ts` (all nine handlers, one-result-per-call, the mode guard, and the
    defaults that decide safety). `codeAgentTools.test.ts` now sweeps 512 flag combinations and locks that
    Launch adds exactly the terminal tools, removes nothing, is suppressed read-only, and never
    cross-advertises with Orchestrate.
  - **🔴 The first real session found seven bugs. Each is a class, not a typo — keep the fixes.**
    1. **A CLI the user HAD installed was reported as missing, and the orchestrator then ran a
       different one.** `~/.opencode/bin` (OpenCode's own installer path) was not in
       `process.rs::augmented_path()`, while `~/.local/bin` (claude, codex) was — so from the packaged
       GUI app, which inherits launchd's minimal PATH, `chatoss launch opencode` could not find the
       binary. **Any CLI Launch can start must have its install dir on that list**, and the
       `augmented_path` test now asserts both dirs. Reproduce with
       `env -i HOME=$HOME PATH=<augmented> chatoss launch opencode --model <id>` — and pass `--model`,
       or you stop at the model picker BEFORE the binary check and learn nothing.
    2. **A failed spawn is not permission to substitute a CLI.** The orchestrator asked the user, was
       told OpenCode, hit (1), and silently retried with Claude Code — ignoring the answer AND burying
       the real fault. The batch failure result now forbids this explicitly.
    3. **`complexity` was never advertised.** `readSpec` read it and `resolveTerminalModel` branched on
       it, but neither spawn schema offered it — so it was always `undefined`, every agent fell back to
       the chat's own model, and Settings → Launch's complexity mapping was **dead config that nothing
       errored about**. `launchTools.test.ts` now asserts both schemas advertise it with the three-tier
       enum. 🔴 The general rule: a handler that reads a field the SCHEMA does not offer is dead code,
       and `tsc` cannot see it.
    4. **The CLI-choice card never went away.** `askUser` only SETS `pendingQuestion`; the caller clears
       it (every other pause site does). `awaitCliChoice` did not, so the card sat there after answering.
    5. **A wait on one agent stranded the others.** The orchestrator sat in `wait_for_terminal_agent` for
       minutes while two agents were parked on permission prompts only it could answer — the wake effect
       deliberately does not inject a turn while one is running, so blocked siblings were invisible for
       the whole wait. `waitFor` now ends early on a blocked SIBLING and the result names it first.
    6. **A destructive control sat where the dismiss control belongs.** The card header had a close ✕
       beside the fullscreen toggle; in fullscreen a user reached for it meaning "exit full screen" and
       killed the agent instantly, no confirmation. The kill ✕ is **gone**. Stopping a live agent stays
       deliberate: type into the terminal, or tell the Launch agent. (The ✕ that exists now is a
       DISMISS: it renders only on a card whose process has already `exited`, never in fullscreen, and
       removes the card without touching the branch — `launch.dismiss` refuses a live agent. That is the
       one property that makes an ✕ acceptable there; see review-pass item 4.)
    7. **Empty dead cards piled up, and new agents landed off-screen.** The ticker now reaps a card that
       is `exited` + never did a task's worth of work + not merged, after a 20s grace (scoped hard so it
       can never eat a real report — an agent that died MID-work has output and is kept). The panel
       renders **newest-first**; the reversal is in the VIEW because the registry's oldest-first order is
       what `resolveAgentId` ("the last one is newest") and the snapshot's chronology depend on.

  - **🔴 A SECOND real session found five more. These are the subtle ones.**
    1. **The launch server reset connections at random — a PRODUCTION bug that presented as a flaky
       test.** `start_server` makes the listener non-blocking so the accept loop can poll for an app
       quit, and **on macOS/BSD an accepted socket INHERITS `O_NONBLOCK` from its listener** (on Linux
       it does not). `handle_connection` does ordinary blocking I/O, so a request that arrived a moment
       late returned `WouldBlock`, the handler treated it as malformed and returned, and the socket was
       dropped with unread bytes queued — which makes the kernel send **RST**. The client sees
       "Connection reset by peer" on a request the server never parsed. It surfaced as
       `launch::tests::server_health_models_and_unknown_paths` failing ~5-8% of full `cargo test` runs
       (and two sibling tests), which is why it looked like test flake — but the same path serves real
       coding CLIs. `spawn_connection` now clears the flag, the test helper CALLS spawn_connection
       instead of hand-rolling its own accept (the hand-rolled copy is how the two drifted), and
       `accepted_sockets_are_blocking_even_though_the_listener_is_not` asserts the OS flag directly
       rather than hoping a timing test catches it. 60/60 clean after, 5/60 failing before.
    2. **Boot was detected as "quiet", so the task was pasted into a CLI with no input box.** OpenCode
       prints one line and then goes silent for SECONDS before drawing its TUI; a 1.2s quiet window
       fired inside that gap and the pasted prompt vanished, leaving a terminal showing nothing but
       `chatoss: launching …` forever. Booted now means **parked at the input box** — `ptyIdle` (the
       foreground process blocked on a tty read) or `tailAtPrompt` — with a generous 6s quiet
       FALLBACK only for platforms with no `ptyIdle` (Windows). Waiting too long merely delays a
       spawn; firing too early loses the task silently, so the asymmetry is deliberate.
    3. **Stop did nothing for minutes.** A spawn is the longest thing a Launch turn does — a git
       worktree checkout of a large repo plus a CLI boot, per agent, SEQUENTIALLY (sequential on
       purpose: concurrent `git worktree add` races the index lock). Nothing checked the turn's abort
       signal, so Stop was invisible until the whole batch finished. The signal is now checked between
       agents, before the worktree, after it (rolling the worktree back), and throughout the boot wait.
    4. **"Ask every time" asked ONE unlabelled question for all five agents.** It was deliberately
       once-per-batch to avoid N modal pauses — but that answers a question the user was not asking:
       the whole point of the setting is putting the investigation on one CLI and the refactor on
       another. It then asked **per agent**, then once with a free-text grammar, and is now the
       **setup CARD** below — one pause, one row per agent. A cancel stops the batch rather than
       skipping one and continuing to prompt.
    5. **🔴 Worktrees page: `opacity: 0` does not remove a grid item.** In Launch and Create the hidden
       panes are IN-FLOW grid children pinned to columns 2 and 3, so an invisible one still forces its
       track AND pushes itself into an implicit ROW 2 — the page rendered 581px wide in a 1031px shell
       with 301px of dead space above it ("tons of top padding"). Collapsing the template to `1fr` does
       NOT help: an explicitly-placed child creates implicit columns regardless. Only `display: none`
       removes them. Code mode was unaffected purely because its sidebar is `position: absolute` and
       never had a track — which is why the same `opacity: 0` idiom was safe there and wrong here.

  - **🔴🔴 A THIRD session found the one that broke everything: THE TASK WAS NEVER DELIVERED.**
    Symptom: five agents "started", one CLI showed a single line and never changed, the cards went
    GREEN, and the orchestrator reported success for work nobody had done. It is ONE causal chain,
    and every link is a separate lesson. It was found by spawning the real CLIs in a PTY under the
    app's exact conditions (120×34, launchd-minimal env, worktree cwd) and reading the bytes —
    reading the code would not have found any of it.
    1. **`isWaitingForInput()` described the WRAPPER, not the CLI** (`pty.rs`). Launch spawns
       `chatoss launch <cli>`, so the PTY's foreground process group is `chatoss` — the session
       leader, blocked in `waitpid()` for the whole session — PLUS the real coding CLI.
       `find_process_in_group` PREFERRED the leader (`if pid == pgid { return … }`) and sampled only
       it. A process parked in `waitpid` never accrues CPU, so `busy` went false on the SECOND poll
       and stayed false forever, for every agent, whatever the CLI was doing. The primitive was
       answering a question about a process that does nothing. It now samples the whole GROUP (CPU
       summed over all members, keyed by pgid so a wrapper handing off to its child does not reset
       the delta) and reports the LEAF. 🔴 The shell short-circuit applies only to a LONE shell:
       `bash -c "npm test"` is how every coding CLI runs a shell tool call, and matching on the name
       reported those as "waiting for input" for the command's entire run.
    2. **The task was pasted while the tty was still in COOKED mode, so it was never delivered**
       (`useLaunchTerminals.ts`). `waitForBoot` treated (1)'s permanently-true `ptyIdle` as "the input
       box is ready" and fired at ~1s. 🔴 **A PTY starts in the kernel's line discipline.** Until a TUI
       switches the terminal to RAW mode, written bytes are echoed and buffered by the tty driver and
       the `\r` submits the line to whoever reads next — the CLI receives NOTHING. This is not "the
       paste arrived early", it is "the paste never arrived". Verified: pasting at t=1.0s left
       OpenCode at an EMPTY input box with its placeholder still showing. Booted now means **DECSET
       ?2004 (bracketed paste) is on AND the output has settled** — the mode flip is the CLI saying it
       has taken the terminal, the host already sniffs it (`ModeSniffer`), and `paste()` reports
       whether it could bracket, so one fact both gates and confirms the send. The flip ALONE is too
       early: all three enable it seconds before they finish drawing, and OpenCode has a ~1.7s gap in
       the MIDDLE of its first paint that a short settle fires inside.
    3. **Nothing checked that the task arrived, and "never started" was reported as "done"**
       (`launchStatus.ts`). `deriveTerminalStatus` returned `idle` — which the whole mode defines as
       "its turn is COMPLETE" — for "quiet, task not submitted". That is what turned a silent
       delivery failure into a confident success report. 🔴 Not-yet-submitted is now NEVER idle, and
       every send is confirmed against the CLI's **rendered screen** and re-sent if absent; a task
       that cannot be delivered is a **spawn FAILURE**, because an agent holding a worktree and a live
       CLI that was never told what to do is worse than no agent — it looks exactly like one that is
       working. Checked against eight real captures: cleanly separates the four that landed from the
       four that were lost. 🔴 Verify on the RENDERED screen, never raw bytes — Claude Code interleaves
       cursor moves between characters, so a raw substring search called a landed task missing and
       **ran it three times**.
    4. **`codex --full-auto` no longer exists** (removed by codex-cli 0.149.1). clap exits 2 before
       the TUI starts, so every Codex agent died instantly — the exact failure the OpenCode note
       warns about, arrived by the flag being REMOVED rather than invented. Now `--sandbox
       workspace-write --ask-for-approval on-request`, verified booting against the real CLI. **A
       permission flag is a fact about an installed version, not a constant** — re-verify it.
    4b. **…and behind that flag, Codex had stopped speaking the server's language at all.** With the
       flag fixed it booted, took its task, and died on the first model call with `unexpected status
       404 Not Found: Unknown path /v1/responses`. Codex 0.149+ speaks ONLY the OpenAI **Responses**
       API — it refuses `wire_api = "chat"` outright and exits telling you to set `"responses"`. So
       the local server gained a THIRD dialect (`serve_responses` + `responses_request_to_openai` +
       `OpenaiToResponses`), translating both ways through chat-completions exactly as the Anthropic
       pair does; no backing model speaks Responses either, and an Anthropic-wire model goes
       Responses → chat → Anthropic → chat → Responses. 🔴 **Responses is an ITEM protocol, not a
       token protocol**, and that is the whole difficulty: chat-completions says "here are more
       characters", Responses says "output item 0 opened, it is a message, its content part 0
       opened, here is a delta, the part closed, the item closed". The client ASSEMBLES items, so an
       `output_item.added` with no matching `.done` — or a stream with no `response.completed` —
       leaves it waiting for an item that never arrives, which presents as a HANG, not an error.
       Hence `finish()` runs on every exit path and the tests assert the exact event sequences.
       Other traps, each a real translation bug if missed: `instructions` is the system prompt;
       `input` is a flat item list where tool traffic is two SIBLING items (`function_call`,
       `function_call_output`) rather than an assistant message plus a `tool` message; a Responses
       tool is FLAT (`{type:"function", name, parameters}`) where a chat tool nests under
       `function`; `max_output_tokens` is `max_tokens`; and `reasoning` items must be DROPPED
       (providers reject unknown roles). Verified against the real CLI end to end — Codex received
       its task, made a shell tool call, read the result, and answered, agreeing with what OpenCode
       and Claude Code independently reported for the same question.
    5. **`idle` was unreachable, and no threshold can fix it.** Measured: `tailAtPrompt` is false for
       all three CLIs when parked (the last non-empty line is chrome — OpenCode's status bar, Claude
       Code's `⏵⏵ accept edits on`), and `ptyIdle` cannot separate "parked at the prompt" from
       "waiting on an HTTP response" **even in principle** — both burn almost nothing, and the bands
       overlap (OpenCode parked 0.013–0.067 of a core per poll; Claude Code WORKING dips to
       0.012–0.047). No threshold was invented. What IS reliable is silence: all three animate an
       elapsed-seconds counter while they think, so 15s of total silence settles a turn
       (`IDLE_WITHOUT_SIGNAL_MS`). A confirmed signal still wins when there is one; this is the floor
       that makes `idle` reachable at all. 🔴 Don't re-try the CPU threshold — the numbers are here.
    6. **A macOS process name carried stale buffer bytes** (`pty.rs`, pre-existing, found by asserting
       on the name for the first time). `pbsi_comm` is a fixed 17-byte C buffer whose tail the kernel
       does not zero; `trim_end_matches('\0')` strips only TRAILING NULs, so names came back as
       `cat\0\0oss-d50fa7`. Nothing asserted on the name, so it went unnoticed — and it silently
       disabled the shell short-circuit, since `is_shell_name("zsh\0\0…")` is false. Stop at the FIRST
       NUL.
    7. **Stop was unguarded exactly where the time goes.** `git_worktree_add` is a blocking Rust
       command with no cancellation that takes tens of seconds on a large repo, run once per agent,
       sequentially. The abort signal was checked on both SIDES of it — i.e. everywhere except the
       whole duration. It is now RACED against the signal (`raceAbort`; the checkout completes into a
       rollback nobody waits for), a stopped batch RETURNS instead of walking the remaining specs,
       and 🔴 **Stop ends the turn even when some agents already started** — the old rule ended it only
       if EVERY agent failed, so stopping a batch whose first agent had spawned returned an ordinary
       tool result and the model carried on making requests.
    8. **`detectPrompt` looked at the last 8 rows of the GRID, not of the CONTENT** — and a TUI pads
       its frame with blanks. Codex's folder-trust dialog sits at rows 11–12 of a 34-row screen, so
       the window was eight EMPTY lines and the dialog was never seen: the app could not auto-answer
       the ONE prompt it is supposed to answer for every single spawn, and every Codex agent sat on
       the gate until its boot timed out. Compounding it, Codex marks the selected option with `›`
       (U+203A), which is NOT Claude Code's `❯` (U+276F) and was missing from the glyph class, so the
       row would not have matched even inside the window. The scan is now anchored to the last line
       with content. 🔴 A screen-text heuristic must be written against a REAL rendered screen —
       feed a live capture through the app's own `HeadlessTerminal` — because a fixture someone
       imagined has no padding and no unfamiliar glyphs.
    9. **The output buffer was fed inside each SUBSCRIBER's listener** (`terminalApi.ts`), which
       registers asynchronously. Everything a child emitted before that subscription resolved was
       never buffered — and the output that matters most arrives first: a CLI that dies instantly
       writes its whole error and exits inside that window, so `getOutput()` came back EMPTY for
       exactly the failure whose report is built from it. That is how `codex --full-auto` presented:
       "exited immediately (code 2)" with no reason. Two subscribers also meant every chunk was
       buffered and drawn TWICE. Now one eagerly-registered listener per session owns the buffer,
       the screen and the degenerate detector, and subscribers are fan-out only. 🔴 Moving work to
       construction time means a failure there is an unhandled rejection thrown from a constructor —
       all three are guarded, and the session stays usable with an empty buffer.
    10. **A paused turn must never sit below the fold.** The transcript hands scrolling back the moment
       the user nudges up (right for streaming text). Asking per agent puts a "which coding CLI?" card
       at the bottom of a chat the user has scrolled up in: a live spinner, no visible reason, and
       nothing can progress until they answer a question they cannot see. A pause now re-arms the
       stick and jumps — the one case that overrides where the user scrolled to. Related: a batch is
       minutes long and showed a fixed "starting 5 agents" throughout, which is indistinguishable
       from a hang; `ToolContext.progress(detail)` retargets the spinner's detail per agent.
    - **How to reproduce any of this without the GUI.** `scripts`-free, ~30 lines of Python: open a
      PTY at 120×34, spawn `chatoss launch <cli> --model <id>` with `cwd` set to a worktree and a
      launchd-minimal env, and dump the bytes with timestamps. Feed the capture through the app's OWN
      `HeadlessTerminal` under `npx tsx` to get the rendered screen — that is the same emulator
      `getScreen()` uses, so `tailLooksLikePrompt`, `submitMarker` and `flattenScreen` can be checked
      against ground truth instead of against a fixture someone imagined. The PTY-state fix is pinned
      by real-kernel tests in `pty.rs` that need no CLI at all: `/bin/sh -c '<burn>' ; :` reproduces
      the wrapper-plus-worker shape exactly.

  - **🔴 A FOURTH pass — a code review of the whole day's work (2026-09-01) — found these. Each is
    a class; keep the fixes.**
    1. **A CLI that exited on its own was never published.** The ticker publishes when an agent's
       DERIVED status differs from the one on its ref — and the exit listener wrote `'exited'` onto the
       ref itself, so the ticker saw no difference. The card stayed blue "working" on a dead process,
       and the wake never fired, until some OTHER agent happened to change state. `AgentRuntime.dirty`
       is the fix: a listener that changes something the status compare cannot see (the exit, a
       question whose TEXT changed while the status stayed needs-input) sets it, and the next tick
       publishes regardless. 🔴 The general rule: a publish-on-change loop must be told about changes
       it cannot derive.
    2. **Wakes were lost when an agent settled during the orchestrator's final response.** The wake
       effect marked its (agent, status, question) key seen BEFORE checking for a live turn, on the
       theory that a mid-turn orchestrator sees the change in its own snapshot. It does — for a change
       that lands before its LAST request. A settle during the final streaming response (tens of
       seconds, no further request) was seen by nobody, and its key was already consumed, so that agent
       sat idle — or blocked on a question — forever. Now the effect returns without consuming while a
       run is live (`runsRef` AND `runStatusByIdRef`, because a turn marks itself running before it
       registers its controller) and re-runs when the turn ends via the `runStatusById` dep. It also
       skips `merged` agents and `exited` agents with a null exit code (killed by the app on the
       orchestrator's behalf) — a wake for work the orchestrator just did itself is a wasted turn.
    3. **Every status tick re-parented every terminal and dropped the user's keyboard focus.**
       `useLaunchTerminals` returns a memo keyed on `revision`, so the `launch` object is NEW on every
       publish — and `<TerminalCard>`'s attach/fit effects listed `launch` in their deps. Each tick
       therefore parked the xterm off-screen, re-appended it, refit it and resized the PTY, for every
       card; a user typing into one terminal lost focus whenever another agent so much as went idle.
       The effects key on the stable callbacks (`launch.attach`, `launch.fit`) now. 🔴 Never put a
       revision-keyed memo object in an effect's deps; destructure the stable member.
    4. **Finished agents were blank boxes that could never be cleared.** `teardown` disposed the xterm,
       so a merged or closed card showed an empty terminal under a header saying "merged" — the final
       report gone at the moment it mattered — and nothing could remove a dead card (the reaper eats
       only EMPTY ones, deliberately). The xterm now outlives the PTY (`disposeDom` is separate from
       `teardown`), a dead card is dimmed rather than emptied, and a DISMISS ✕ appears on `exited`
       cards only (`launch.dismiss` refuses a live agent, and it is hidden in fullscreen).
    5. **Merge/close/failure had no visible outcome on the card.** The panel's Merge button discarded
       the result: a conflict looked exactly like a no-op. `TerminalAgentRef.note` is the app's own
       annotation — merged into what, conflicted on how many files, closed why, a spawn that never
       delivered its task, the exit code — rendered as a card footer whenever the agent is not plainly
       working, handed to the model in the snapshot and the read header, and written by every outcome
       path in `merge()` (which also now publishes on failure). Distinct from `summary`, which is the
       screen-derived last line.
    6. **A keypress-only follow-up could leave an agent `starting` forever.** `deriveTerminalStatus`
       returned `starting` for ANY submitted agent below `MIN_WORK_BYTES`, however long it was silent —
       and `send { key: "enter" }` can redraw fewer bytes than that and then stop. The wait timed out,
       the wake never fired, the card stayed blue. Past `IDLE_WITHOUT_SIGNAL_MS` of silence the ordinary
       parked/silence rules decide now; the no-task guard above it is untouched (never idle with no
       task), and the floor cannot fire faster than the full-output path.
    7. **Stop had two dishonest paths.** Stop DURING `wait_for_terminal_agent` fell into the verdict's
       final branch, which assumed the only unsettled way out was an exit, and told the model "WORKING:
       actively producing output. The process has exited." — then gave it another request. It reports
       the interruption and ends the turn now. Stop DURING the task submit left a live, taskless CLI
       parked as a blue card that could not even be dismissed (the process was alive); it is a cancel
       now, torn down with its worktree exactly like Stop during boot. A genuine delivery failure still
       keeps the terminal open (the model is told to look at it) and writes the reason to the card.
    8. **The one-agent spawn path dropped the no-substitution rule.** `handleSpawnTerminalAgent`
       returned the bare error for a failure, while the batch path returned `spawnSummary` with the
       "do NOT retry with a different CLI" instruction — so the lone-spawn case was exactly where the
       orchestrator felt free to swap CLIs. Both paths use the summary now.
    9. **`requested_model_id` could not resolve the slug of the model the CLI was launched with.**
       `chatoss launch --model <id>` hands the CLI `model_slug(id)`, which the CLI sends back on every
       request; when that id was NOT in the exported catalog (a hand-pinned model, or a fresh profile
       with no catalog) the slug fell through to "treat as a literal id" and `gemma4-12b` resolved to
       nothing. The slug of the fallback now means the fallback. Also: a doubled `#[test]` attribute ran
       `accepted_sockets_are_blocking…` twice under a comment that belonged to a different test — rustc
       accepts the duplicate silently, so read the test list, not just the summary line.
  - **🔴 A FIFTH pass — a full review of the mode (2026-09-22), after the owner stopped using it as
    "still a bit buggy". Each is a class; keep the fixes.**
    1. **The effort never reached the agents** — see the effort bullet above (null effort + a map that
       only knows tier models; Ollama's `think` inert on `/v1`; direct CLIs got nothing).
    2. **The prompt contradicted itself about permission.** ANSWERING AGENTS said "put a command
       approval to the USER … they have not turned it on" while a core rule from the unconditional-
       bypass era said "an agent asking for PERMISSION is a BUG … answer it once" — and the first was
       false for every user who HAD turned the setting on. The permission text is now built from
       Settings → Launch → "Auto-approve everything" (`launchPermissionPhrases` in `projectContext.ts`,
       threaded as `launchAutoApproveAll` through the request AND the gauge), as is the spawn summary;
       `launchPermissionPrompt.test.ts` pins that each variant says exactly one thing.
    3. **THE WAKE WENT DEAF after an agent's first settle.** (a) Its key was
       `id:status:question`, so a second idle after a follow-up — or a second approval showing the same
       unparsed-dialog text — was the SAME key and never woke anyone; the key now carries the agent's
       INPUT ROUND (`ref.round`, bumped by send / answerPrompt / the user pressing Enter in the terminal — not per character, or a user typing an answer would wake the orchestrator mid-answer;
       `launchWakeKey`). (b) It skipped `merged` agents — written when merging was the orchestrator's
       own act and killed the agent; with auto-merge keeping agents alive, one merge silenced the agent
       for good. (c) It fired on the same publish that STARTS the auto-merge, carrying no outcome, and
       its IDLE line told the model to read the transcript and `merge_terminal_agent` — the opposite of
       the doctrine (and a manual merge with keepWorktree:false kills the agent). It now waits for
       `ref.merging` to clear (without consuming the key) and says "act on the outcome". (d) An idle a
       `wait_for_terminal_agent` already handed back is marked seen, so the turn's end does not start a
       second turn to report it; needs-input/error settles still wake after the turn (someone must act).
       (e) An unparsed question arrives WITH its screen (1200 chars), saving a read round-trip.
    4. **Error detection fired on ordinary work, and latched.** Bare `429`/`401`/`403` matched line
       numbers, stack frames and "Compiled 403 modules"; bare "rate limits" matched a docs task; bare
       "context window" matched any mention — and three repeats put a healthy agent in `error-loop`,
       which OUTRANKS idle (never done, never auto-merged, "will NOT recover"), while "context window"
       drove the ESC + `/compact` recovery into it mid-task. Worse, Ink CLIs re-render the live region
       every frame, so ONE mention repeats three times in a second. Now: status codes need an error
       context, overflow needs a specific phrase AND an error marker, a repeat within
       `ERROR_REPEAT_MIN_GAP_MS` is a repaint not a retry (`nextErrorCount`), the count drops once the
       error leaves the screen's tail (`errorStillOnScreen`), and a send clears the `degenerate` latch
       (it outranked everything, so a corrected agent could never recover).
    5. **Branch deletion lost committed work.** Spawns reuse a branch on purpose, and every failed/
       stopped spawn's rollback `git branch -D`'d whatever it was handed — the earlier agent's commits
       included. `retireWorktree` deleted a branch because round 1 once merged, destroying round 2's
       commit. Now rollback deletes only a branch THIS spawn created (checked against
       `gitListBranches` first), and retire deletes only when merged AND nothing was just committed AND
       nothing was sent since the merge. And **branch names carry a per-chat suffix**
       (`launchBranchScope`): a new chat's "fix-tests" used to check out an old chat's branch at its old
       tip and auto-merge work done on stale code.
    6. **Merges raced.** Only auto-merges used the serial queue; the tool and the panel button ran
       `git merge` beside them. All merges share `runSerializedMerge` now (`mergeRef` is the UNQUEUED
       body, because the auto-merge already holds a slot — queueing from inside would deadlock).
    7. Smaller: `close()` killed LAST (lost writes; on Windows removed a live process's cwd) — it kills
       first now, and chat-delete sequences kill → retire; the empty-card reaper was unreachable (a
       `continue` for inactive runtimes ran before it) and counted `bytesSinceTask` (reset per send);
       dismiss/reaper leaked the worktree folder (→ WORKTREE_PATH_EXISTS on respawn); the stall nudge
       pasted "are you still working?" into taskless agents parked on a dialog; Stop during boot left a
       red failed-spawn card; a text-only send was reported as submitted; typing into a terminal never
       re-armed auto-merge; the Merge button vanished after the first auto-merge; the Launch layout
       applied on the Remix tab (`launchMode` gated Create only); `spawnTerminalSession` listened for
       the exit lazily, so a CLI dying inside that window was never marked exited; the batch spawn
       schema never offered `cwd`.
    8. **The loopback server — the Rust half of the same review** (each checked against the real CLIs:
       codex 0.153.4 and Claude Code 2.1.272, in a sandbox with scratch homes and loopback-only network).
       - **A broken upstream stream reached the CLI as a SUCCESS.** A mid-body failure, or an upstream
         `{"error":…}` chunk, ended as a clean `message_stop` / `response.completed` / `[DONE]`, so the
         CLI accepted a truncated answer as the whole one. Every dialect now ends in its OWN failure shape
         (`event: error` for Claude Code, `response.failed` for Codex, an AI-SDK `{"error":…}` chunk and
         an unterminated body for OpenCode), and SSE goes out `Transfer-Encoding: chunked` so a client can
         tell a cut body from a finished one. Both real CLIs retry on these.
       - 🔴 **Codex's model catalog silently dropped codex's entire system prompt.** With
         `model_catalog_json`, codex sends NO `instructions`; without it, its ~17k-char prompt. A catalog
         entry without `base_instructions` makes codex refuse to start. The catalog is gone. A top-level
         `model_context_window` gives the same effective window and keeps the prompt. The cost is
         codex's harmless "Model metadata … not found" startup warning, which `launchStatus.ts` already
         ignores. `codex_config_toml_is_exactly_the_document_verified_against_codex` pins the file that
         was run through codex, so re-verify with codex before changing it.
       - Codex's default stream-idle timeout cut off a thinking model's silent first minutes. Now
         `stream_idle_timeout_ms = 1800000` sits in the provider table, and `response.created` /
         `in_progress` go out the moment the upstream answers 200. No reasoning events are invented.
       - Claude Code's OWN model picks (sub-agents, the small/fast model, the opus/sonnet/haiku aliases)
         named real Anthropic ids, which the server can't resolve. `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL`,
         `CLAUDE_CODE_SUBAGENT_MODEL` and `ANTHROPIC_SMALL_FAST_MODEL` now all name the launch's handle.
       - 🔴 **The server refuses web pages and rebound host names** (`foreign_request_rejection`). It
         refuses ANY `Origin` header (`null` included) and any `Host` that isn't `127.0.0.1` /
         `localhost` / `[::1]`. Every real client sends `Host: 127.0.0.1:<port>` and no Origin: codex,
         Claude Code, the `chatoss` CLI, curl, and OpenCode 1.18.32. OpenCode was checked by
         capturing its real request headers (Bun fetch via `ai-sdk/provider-utils`). The app reaches
         the server only through `invoke`. The server never sent CORS headers, so no browser page could
         ever read a reply. The refusal closes blind "simple" POSTs, which could spend the user's cloud
         credits, and breaks no legitimate client.
         🔴 Probing `opencode run` from a tool shell: give it `< /dev/null`. It reads piped stdin
         until EOF, and a tool's stdin never closes, so it hangs silently right after `init`.
         So a future webview or `.aip` caller must go through Rust, never `fetch()`, or it will get a
         403. Codex sends an `originator` header, so the check matches the header NAME exactly.
       - Responses→chat: parallel `function_call` items now fold into ONE assistant turn (one message per
         call was an invalid history), `developer` becomes `system`, and cached tokens are no longer
         counted twice in Claude Code's context gauge (it sums input + cache-creation + cache-read).
       - Windows "Install chatoss command" looked for `chatoss` without `.exe`
         (`bundled_cli_file_name()` uses `EXE_SUFFIX`), and `%USERPROFILE%\.chatoss\bin` is on the PATH
         extras. Per-launch handles are retained by LAST USE, not creation, so a long run's handle can't
         be pruned mid-run. On Windows, `~/.claude.json` trust seeding used to DELETE the file and then
         rename the temp file over it, believing `fs::rename` can't replace a file there (it can). A
         running Claude Code could then find no config, and a failed rename left none at all. It now
         uses `rename_over`: one atomic replace, with the Windows retry for a file that is still held.
       - **Claude Code assumed a 200k window for every launch**, because it knows no window for a model
         id it does not recognise, and its auto-compact kept sessions within that whatever the model held.
         `claude_code_env` now sets `CLAUDE_CODE_MAX_CONTEXT_TOKENS` to the same known window codex gets
         (`ollama_context_length`, i.e. `/api/show`), and omits it when unknown. This is the Claude Code
         twin of `model_context_window`. Reading the 2.1.272 bundle shows the variable is honoured only
         for non-`claude-` model ids, which launch handles and slugs always are. The `/api/show` number
         is the model's TRAINED window. It matches the runtime only when the daemon's
         `OLLAMA_CONTEXT_LENGTH` (VRAM-based by default, 262144 on the owner's 51.8 GiB Mac) is at least
         that large; `/v1` cannot send `num_ctx`.
       - **Not done yet:** the reverse translation (Anthropic upstream → chat/Responses clients) leaves
         cache reads out of `prompt_tokens`.
  - **Lifecycle leaks, and which ones are deliberate.** Deleting a Launch chat calls
    `disposeConversation(id)` FIRST — synchronously, before the conversation leaves state — because N real
    CLI processes with no UI that can reach them cannot be stopped short of quitting the app; the wake
    effect reaps orphans as a backstop (for a delete in another window). Their worktree **branches** are
    left alone on purpose: the chat is gone, the work those agents committed is not, and `WorktreesPage`
    is where a user reviews or prunes it. Same reasoning for app quit — the PTYs die (`keepOnQuit: false`),
    the branches survive. Launch branches are prefixed `launch/` precisely so they are recognisable in
    `git branch` and in that page.
  - **Deliberately NOT done, and why:** Launch mode is absent from `lib/engineService/engine.js` (the
    .aip-facing engine). That service has no PTY registry, no xterm, and no worktree lifecycle, so adding
    the mode there would advertise tools it cannot dispatch — the exact "no ghost tools" rule. `.aip` apps
    that want terminal agents already have the raw primitives (`terminal.spawn` + `key`/`paste`/`modes`),
    which is how Term Coder is built.

  Switch modes from the composer **pill** OR by typing a **slash command** (`/agent` / `/auto` / `/plan` / `/ask` / `/orchestrate` / `/launch`):
  the composer (`CodeChatPane.tsx`) shows a filtered popover — `.slash-popover`, reusing the mention-popover
  shell — when a `/word` token is under the caret **anywhere in the input** (not just when the whole field is
  `/word` — `/` starts a token at the start of the input or after whitespace, so `src/lib/foo` and `http://`
  never trigger it); ↑/↓ move the highlight, **Enter/Tab apply** it (switch mode + remove just that token,
  keeping the rest of what was typed, *no message sent*), Esc dismisses. `setMode` calls `ensureConversation`, so
  switching mode on a brand-new Code chat creates the conversation and sticks (it used to silently no-op
  with no active conversation). The full-string `/plan ` etc. is also caught in `handleSend` as a fallback —
  **🔴 via `SLASH_MODE_COMMANDS`, derived from `MODE_OPTIONS`, never a hand-written `||` chain.** It WAS such a
  chain, and adding the sixth mode broke exactly half of the feature in a way nothing surfaced: the popover
  path filters `MODE_OPTIONS` and picked `/launch` up for free, while typing the whole command and pressing
  Enter fell through the check and **sent `/launch` to the model as a message**. Any new mode-adjacent list
  (the Settings default-mode segmented control is the other one) must read from `MODE_OPTIONS`.
  - **Read-only is a hard STOP, not a loop.** If a Plan/Ask turn tries a mutating action (`run_command`
    or a mutating board/code tool), the engine ends the turn and sets **`modeBlocked`** on the message
    (`blockReadOnly` in `streamAssistantReply`). The pane renders a `.code-modeblock` block with **"Switch
    to Agent & run"** (`retryInAgentMode` — re-runs the *same* prior user message in Agent mode) and a plain
    **"Switch to Agent mode"** (`setMode('agent')`). It used to `continue` the loop on rejected calls, which
    looked stuck — that was the "said it'd do it then hung in Ask mode" bug. Read-only *read* tools
    (`list_dir`/`read_file`/`search`/`get_board`) still run normally and don't trip the block. The banner also
    has a **dismiss `×`** (`.code-modeblock-dismiss` → `engine.dismissModeBlock` clears `modeBlocked`) to decline
    and **stay in the current mode**, and **sending another message clears any pending banner** (runTurn strips
    `modeBlocked` off prior messages) so a stale "switch?" prompt doesn't linger.
  - **Read-only offers a switch instead of dead-ending (`request_agent_mode`).** Mutating tools aren't
    advertised in Plan/Ask, so a compliant model would otherwise just *refuse in prose* ("I can't / not
    exposed to me / use another app/API") when the user asks for a change — which made users think the app
    was broken when they only needed Agent mode. Fix: in read-only mode the engine **also advertises a
    `request_agent_mode` tool** (`REQUEST_AGENT_MODE_TOOL` in `useChat`), and the Plan/Ask + board
    read-only hints (`projectContext.ts`) tell the model to **call it instead of refusing** whenever the
    user wants a change. The handler routes to `blockReadOnly(summary)` → the same `modeBlocked` banner →
    one-click **Switch to Agent & run**. So the AI *offers the switch* (the user's ask: "ask if the user
    wants to switch to Agent mode"). **Plan/Ask purity is preserved** — investigation/planning/answering is
    unchanged; the tool only fires on an explicit change request. NB: Plan/Ask modes exist **only in Code**
    — Chat and Kanban have no read-only mode (tools are always on there), so this is Code-only.
  - **Plan results render on TWO synced surfaces: an inline card AND a drawer tab.** A completed
    Plan-mode answer is stamped **`isPlan` / `planStatus`** and renders as a `.code-plan-card`
    ("Implementation plan" header) inline in the transcript with **Approve & build** (`approvePlan` →
    `setMode('agent')` + run "Implement the plan above" with a `mode:'agent'` `TurnOptions` override so
    it doesn't race state), **Revise** (focus the composer, stay in Plan mode), **Dismiss** (`dismissPlan`).
    A new plan **supersedes** any earlier pending one (only the latest shows buttons) — and supersession
    happens **at SEND time, not arrival**: a new Plan-mode turn's `runTurn` flips any pending plan to
    `planStatus: 'superseded'` immediately (rendered as a muted "Superseded — revised plan below" tag, no
    buttons), and the streaming `WorkingIndicator` reads **"Planning…" / "Working on a revised plan…"** in
    Plan mode — so a Revise round-trip visibly reads as deliberate re-planning, never as a stuck turn or two
    competing Approve buttons (a real user-confusion bug). **A plan whose tail asks the user questions is NOT
    stamped `isPlan`** (`endsWithOpenQuestion` in `useChat.ts`, exported + tsx-unit-tested: a `?` in the
    last two paragraphs or a "question/decision for you" marker in the tail) — it renders as a normal reply so
    the user answers first; `PLAN_MODE_HINT` also tells the model to resolve questions via `ask_question`
    BEFORE writing the final plan and never to end a plan with questions (an Approve button under open
    questions was the bug). **A long plan also
    gets a dedicated "Plan" tab in the work-area drawer** (`PlanView.tsx`) — a document-sized reading
    surface with a sticky header/footer, since a plan is something to actually read and act on, not a
    chat bubble. Both surfaces read the *same* `ChatMessage` and call the *same* `engine.approvePlan`/
    `dismissPlan`, so acting on either one updates both — no separate state. `WorkArea.tsx` derives the
    Plan tab (and whether it's shown at all — only when the active conversation has an `isPlan` message)
    itself from `engine.activeConversation`, so it needed `engine` threaded in alongside `code`
    (previously it only took `code`). A **new pending plan auto-reveals the drawer and switches to the
    Plan tab** (`CodeSection.tsx`, mirrors the file-open auto-reveal + the ⌘J "open drawer + switch tab"
    pattern), tracked by plan id in a ref so it fires once per plan, not on every re-render. The inline
    card **clamps** a long plan (`.code-plan-body`, same `max-height` + `mask-image` fade technique as
    `.msg-bubble-text.faded` — the cap must be UNCONDITIONAL CSS, not gated behind the fade class, or the
    overflow-detection `useLayoutEffect` has nothing to measure against) with a "View full plan ↗"
    affordance that opens the drawer tab; the action row is a sibling OUTSIDE the clamped element so
    Approve/Revise/Dismiss are never clipped. **Revise from the drawer tab** needs to reach
    `CodeChatPane`'s composer from a sibling component (`WorkArea`) — done via a `forwardRef` +
    `useImperativeHandle` (`CodeChatPaneHandle { focusComposer }`) rather than lifting composer state up;
    `CodeSection` holds the ref and passes `() => chatPaneRef.current?.focusComposer()` down to `WorkArea`.
- **Unified `+` / `@` attach picker (all three sections).** Chat, Kanban, and Code share the same popover
  shape (`mentions.css`): a single **"Add a file from your computer…"** action on **TOP**, then the
  **Kanban boards** list. **No project-file list anywhere** — it used to sit under the boards and got
  buried once you had many boards (the original complaint). Both `+` and `@` render this same block.
  In **Code**, the add-file action reads the picked file **client-side** (`readFileAsContext`; images →
  the vision path) into **`attachedContextFiles`** on the conversation — *captured content, not a repo
  path*, so files **outside** the project root work — folded into the send preamble + token gauge via
  `buildFilePreamble`. Boards attach as before (`attachedBoardIds`, `buildMentionPreamble`, resolved live
  at send). ⚠️ The legacy repo-path attach (`attachedFilePaths` / `readAttachedFiles` / `listProjectFiles`)
  is kept in the engine for old chats but **no longer has a picker entry** — don't re-add project files to
  the popover. **In Code, the picker ALSO lists "Other code projects (read-only)"** — every folder in
  `recentProjects` except the chat's own `projectRoot` and already-attached ones. Selecting one calls
  `engine.attachProject(path)`, storing it on `CodeConversation.attachedProjectRoots`; a `.mention-chip.is-project`
  chip (removable via `detachProject`) shows it above the input. Attached projects are surfaced in the
  system prompt via `attachedProjectsHint` (projectContext.ts) and remain in `otherProjects`, so the agent
  peeks at them read-only via the read_file/list_dir/search `project` arg — the write tools take no
  `project` arg, so an attached project is never writable from this chat. The engine merges **`filterKanbanTools()`**-filtered Kanban defs for tool-capable models
  (`kanbanEnabled = toolsEnabled`) and routes those calls to a `createKanbanToolExecutor` focused on the
  @-attached board only (null when none attached) — full board CRUD requires an @-attachment (see "Hybrid
  Kanban tool advertising"; `plan_board` special-cased like in `useKanbanChat`; in read-only Plan/Ask the
  kanban defs are filtered to `READONLY_KANBAN_TOOLS`). A
  **"Work through board"** button calls `startBoardRun`, which drives the board to completion one task at
  a time on the normal tool loop with a **bounded auto-continue** past `MAX_TOOL_ROUNDS`
  (`continuationsLeft`, capped) so a multi-task board isn't cut off. `useChat` takes the `kanban`
  store as a param (threaded from `App.tsx`).
- **Composer footer** (mirrors the Kanban one): a row BELOW the input, capped to the composer width
  (`.code-chat-hint`, `min(100%,760px)`, centered) so it lines up with the input rather than the full pane.
  Bottom-left = the **project selector** (`CodeProjectSelector.tsx`) + the **git branch picker**; bottom-right
  = the token/percentage gauge. `CodeProjectSelector` is the folder-aware analog of the Kanban
  `ProjectSelector` — a plain-text trigger (reusing the global `.project-*` styles from `KanbanChatPane.css`,
  which is injected app-wide) listing **recent folders** + an **"Open folder…"** action. The folder-picker
  logic lives once in `CodeSection.handleOpenFolder` and is shared by the sidebar and the selector.
  - **Switching project brings the conversation along.** The composer's project dropdown is wired to
    `CodeSection.handleSwitchProject` (NOT raw `code.openProject`): it opens the folder **and** calls
    `engine.newChat(path)`, which **rebinds the empty active chat** to the new project (so a chat started
    right after switching lands in the right project) or starts a fresh chat there if the current one
    already has messages. The sidebar project-name click keeps its own behavior (jump to that project's
    chats, else start one). **And the reverse: selecting a chat brings the project along** — the lockstep
    effect re-roots the open session to the active chat's `projectRoot` (see the 🔴 one-root-per-chat
    bullet below), so the footer selector can never display a different project than the chat acts on.
  - **Opening a new project (the "Open folder…" action) switches the current chat to a new chat within
    that project** — `handleOpenFolder` now calls `engine.newChat(picked)` after `code.openProject(picked)`,
    the same rebind/fresh-chat logic as `handleSwitchProject`, so the user lands in a blank conversation
    scoped to the folder they just opened. The Kanban sidebar's "New project" action mirrors this:
    `handleNewProject` calls `engine.newChat(board.id)` after `kanban.createBoard()`, switching the current
    chat to a new chat bound to the new board.
- **Sidebar projects: a `+` (new chat in project), not a count.** Each `code-project-header` shows a
  `.code-project-add` **+** button (was a conversation-count badge) that does `openProject(path)` +
  `engine.newChat(path)` — a new chat bound to that project. (The "No project" pseudo-group still shows a count.)
  **Ported to the other two sidebars too** (Kanban's `KanbanLibrarySidebar.tsx` project rows,
  `.kanban-lib-add`; Chat's folder rows in `App.tsx`, `.folder-add`) — same idea, `engine.newChat(boardId)` /
  a new `createConversation(folderId)` respectively. Both already had a persistent hover-revealed options
  button (`.conversation-more` / `.folder-actions`) that Code's sidebar doesn't have, so unlike Code's
  always-visible `+`, these two also need EXPLICIT non-overlapping space reserved via `margin-right` (sized
  to clear that button's own `right`/width) — the first version hid `+` on row-hover the same way the old
  count did, which meant a click on `+` landed on the now-revealed (but same-position) options button
  instead. Verify any future tweak here with a real coordinate click (not a scripted `.click()`, which
  bypasses hit-testing) — that's the only way this class of overlap bug shows up.
- **Sidebar projects: right-click to remove + a top-right sort control.** A `.code-projects-head` row
  ("PROJECTS" label + a `SortControl`) sits above the scrolling list; the control orders projects
  **'recent'** (open project pinned first, then by last chat activity — the default) or **'alpha'** (strict A→Z
  by folder name), persisted in `chatoss.code.projectSort.v1`. Right-clicking a `code-project-header`
  (`onContextMenu`) opens a `.code-ctx-menu` **portaled to `document.body`** (fixed at the cursor; outside-click
  + Escape close it — same shape as `KanbanRowMenu`, which is the proven WKWebView precedent — portal avoids the
  sidebar's `overflow:hidden` clipping) with "New chat in project" and "Remove from sidebar". **Remove** deletes
  the chats the project owns (those are what keep it listed), drops it from recents via the new
  `useCodeSession.removeRecentProject`, and `closeProject()`s if it was open; it **confirms first** (ConfirmDialog)
  only when the project owns chats (data loss), else removes instantly. The folder on disk is never touched.
- **Sidebar chats: a three-dot ⋯ menu (Rename / Pin / Delete) + a Pinned section** — matches Chat/Kanban.
  Each `conversation-row` has a `.conversation-more` ⋯ button (and right-click / double-click-to-rename) opening
  **`CodeChatMenu`** (portaled to `<body>`, mirrors `KanbanRowMenu` + a pin item). Pinning is `engine.togglePin`
  (new) + `CodeConversation.pinned` (doesn't bump `updatedAt`); pinned chats render in a flat **"Pinned"** section
  above the project groups (`pinnedChats` in the grouping memo) **AND still inside their project group, sorted
  first** (`byPinnedThenRecent`) — both places, exactly like Chat's folders (a pinned chat used to vanish from its
  project, which read as "lost"). The old one-click **`×`** delete button is gone.
  **Pagination is per list**: project groups and No-project chats start at **2** rows (`INITIAL_BATCH`), while
  the **Pinned** section starts at **7** (`PINNED_INITIAL_BATCH`). `initialBatchFor(key)` drives the cap,
  Show-more increments, and Show-less reset; `ShowMoreLess` receives that list's `initial` threshold so its
  Show-less visibility is correct. Do not put Pinned back on the shared two-row cap.
- **"Copy chat" (whole conversation as Markdown) exists in ALL three sections** (rule 7): Chat's topbar
  (`ChatPanel.tsx`, the original), Code's top-right corner cluster (`CodeSection.tsx` — NOT the chat titlebar;
  a button there sits underneath the fixed `.code-window-controls-right` cluster when the drawer is closed, a
  real overlap bug caught in preview), and Kanban's titlebar strip (`KanbanChatPane.tsx`, the strip became a
  flex row with a `.kanban-titlebar-drag` spacer so it stays window-draggable). All three share the same
  `conversationToMarkdown` format (duplicated per the small-helper convention; Code's is exported from
  `CodeChatPane` for `CodeSection` to reuse).
- **Edit-and-resend REWINDS the project (Code).** Every turn stamps `ChatMessage.fileChanges` — each file the
  executor's `recordedChanges` saw, with its FIRST pre-change content (`before`; null for `kind:'add'` or past a
  1MB snapshot cap) — stamped even on an aborted turn, and excluded from replay like `turnSummary`. Editing an
  earlier user message and resending reverts everything after it: `editMessage` (useChat) builds an
  earliest-change-per-path map from the discarded turns, deletes created files (new Rust `delete_file`, confined
  like `write_file`, idempotent), restores edited ones (`writeFile(before)`), then re-runs. The PANE gates this
  with a confirmation modal (`CodeChatPane.submitEdit` → `confirmEditRevert`): it lists the files (relative to the
  chat's project, "will be deleted" markers, `…and N more` past 8) and warns that `run_command` changes aren't
  tracked/undone. **Cancel/Escape/overlay-click must restore the edit composer with the draft intact** — the edit
  composer's outside-click-cancel fires when the user clicks into the modal, so cancel re-opens it
  (`setEditingId`/`setEditText` from the stored pending state).
- **Delete chat is confirmed in ALL three sections** (it used to wipe a Code chat on a single accidental click).
  Each routes through that section's existing confirm machinery: Chat → `setConfirmDialog` (App.tsx), Kanban →
  `setConfirm` (KanbanLibrarySidebar), Code → a generic `confirm` state in CodeSidebar (shared with project-remove).
  The shared `ConfirmDialog` is `danger` + "Delete". The menu's other actions (rename/pin/move) stay one-click.
- **⌘N = new chat in the section on screen** (Code → in the **open project** via `codeEngine.newChat(code.projectRoot)`;
  Kanban → active project; else Chat). Routed through `App.tsx`'s `newChatRef` (assigned after the engines
  exist) so the early keydown + menu listeners call the latest. Like ⌘B, the accelerator is a **native menu
  item** (`main.rs` File → "New Chat", `CmdOrCtrl+N` → emits `new-chat`); the JS keydown is browser-only
  (`!hasDesktopBridge()`). See the ⌘-shortcut gotcha below.
- **Queued messages (Code).** Submitting while a turn is running no longer drops the message — `useChat`
  holds a per-conversation `queuedById` (mirrored in `queuedRef` for synchronous reads), the composer lets
  you submit while streaming (`handleSend` no longer gates on `isStreaming`), and the turn's `finally`
  **drains the queue in order** via `runTurnRef` (latest-runTurn ref, to avoid a stale closure). Queued items
  render in a `.code-queued` strip above the composer with an × (`cancelQueued`); **Stop clears the queue**
  so an aborted turn fires nothing.
- **Live "working" indicator (whole active turn).** `CodeChatPane`'s assistant message renders a persistent
  `WorkingIndicator` (`.code-working` = the global `.plan-spinner` SVG + `.shimmer` text, reused from Kanban)
  whenever `streaming` (this is the last message AND `engine.isStreaming`). It replaces the old one-shot typing
  dots and stays up through thinking + tool runs + re-streaming, then disappears when the turn ends or pauses
  for input (status flips off `'running'` → `isStreaming` false during an `awaiting` approval/question). While
  visible it also shows a live **mm:ss timer**, **tool-call count**, and **session token total** on the
  right (`message.turnLive` / `CodeConversation.sessionTokensUsed`, stamped at turn start and bumped
  after each Ollama request in `useChat.ts` — actual `prompt_eval_count` + `eval_count` when
  available, else estimated). This cumulative total differs from the footer context gauge, which only
  estimates the *next* request size. The separate collapsible `PaneThinking`
  "Thought for X.Xs" trace is unchanged.
- **Live agent transparency — three display-only additions on top of the working indicator, all excluded
  from replay by construction** (none of `runningTool`/`turnSummary`/`plan` are read by
  `buildHistoryTurns`/`HistoryMessage` in `lib/history.ts`, the same reasoning that already protects
  `pendingQuestion`/`pendingCommand`/`isPlan` — no code change was needed there to keep this true):
  - **Per-tool-call live status** (`ChatMessage.runningTool: { name, detail }`). `useChat.ts` sets it
    right before the `await` on `run_command`'s `agentExec` and the generic code-tool branch's
    `codeExecutor.execute(call)`, clears it right after (in `run_command`'s existing `finally`, and
    immediately after the code-tool `await` resolves) — a pure timing change using data the loop already
    computes, no new tool schema. Renders as a small spinner + monospace `name: detail` row
    (`ToolRunning` in `CodeChatPane.tsx`, `.code-tool-running`). Deliberately does NOT show live tool
    *output* — only the name/target — per the "giant unformatted block" lesson above.
  - **End-of-turn summary** (`ChatMessage.turnSummary: { durationMs, toolCalls, filesChanged }`), computed
    once when the turn ends (`toolCallCount`/`turnStartedAt` are turn-local counters; `filesChanged` reuses
    `codeExecutor.recordedChanges.length`, already tracked for self-verification) and gated on
    `toolCallCount > 0` so a plain Q&A turn doesn't grow a "0 tool calls" chip. Renders as an
    always-visible `.code-turn-summary` line ("Worked for 1m40s · 4 tool calls · 2 files changed") —
    it must NOT live inside `.msg-actions` (that's `opacity:0` until hover; a persistent recap needs its
    own always-visible element, a bug caught during implementation).
  - **`update_plan` tool** (`lib/updatePlan.ts`) — a self-reported progress checklist, advertised in every
    mode. Unlike Kanban's `plan_board` (an engine-EXECUTED bulk board build), this is the model calling
    the tool repeatedly through its OWN real tool-call turn to narrate status (`pending`/`in_progress`/
    `completed`/`error`, mapped to the existing `PlanStepStatus` at the parse boundary) — the engine just
    paints `message.plan` (the same `MessagePlan` type Kanban uses; no longer Kanban-only, see its
    updated comment in `ChatPanel.tsx`) with **no `⚙` annotation**, matching `plan_board`'s precedent that
    a live checklist is UI, not a transcript line. Rendered via a **local copy** of Kanban's
    `PlanChecklist`/`PlanStepIcon` in `CodeChatPane.tsx` (this codebase's small-component duplication
    convention — see `Lightbox` — rather than a `kanban/` → `code/` import); the global
    `.plan-checklist`/`.plan-step*` CSS is already loaded app-wide via `KanbanChatPane.css`, so the copy
    is visually identical for free. **Not verified against ground truth** (unlike `recordedChanges`) — the
    model can claim a step "completed" without having done it; treat it as informational, not proof.
    **The running-step spinner animates only while the owning turn is live** (`active` prop on both
    PlanChecklist copies = the same `streaming` flag WorkingIndicator uses): a step the model left
    `in_progress` when the turn ended (finished, stopped, errored) renders as the same arc, static — it
    used to spin forever (fixed 2026-07-03).
  - **Terminal: agent-run commands are visually marked** (`pty.rs`'s `run_agent_exec`). The pre-existing
    bold `$ command` start marker got a "▸ agent" background-pill tag; a NEW end marker (✓/✗ + exit code)
    was added for the normal-completion path, which previously had none (only cancel/timeout printed
    anything, so a long agent command's output ran straight into whatever the user typed next with no
    boundary). Pure Rust change via `emit_to_terminal` calls kept OUTSIDE the command's own stdout-capture
    loop, so the marker bytes never reach `AgentExecResult.output` (what the model reads back) or
    interfere with raw user-typed passthrough (`pty_write`, a fully separate code path from `agent_exec`).
- **`propose_task` tool → top-right task chips (Code AND Create).** A tool-capable Code agent can call `propose_task`
  (`PROPOSE_TASK_TOOL` in `useChat`, advertised alongside `ask_question` in every mode) to SUGGEST follow-up
  work — including tasks in **other repos** via an optional `project` arg (resolved against `recentProjects`).
  The loop intercepts it (doesn't touch files), de-dupes by title+project, and pushes to
  `proposedTasks` (engine state, **session-only** — an ephemeral nudge, not durable content). `CodeSection`
  renders them as `.code-task-chips` pinned top-right (mirrors the Claude desktop chips): each shows its **target project** (folder-name pill in the head; full path in the pill's tooltip and the clamped hover popover — a chip proposed for ANOTHER repo via the `project` arg must never be a mystery) and has **▸ Start**
  (`engine.startProposedTask` → opens the task's project, starts a fresh chat there seeded with the description,
  then runs it — the runTurn is deferred a tick so the open-project state/`codeRef` flush first) and a dismiss ×
  (`dismissProposedTask`). **While the right drawer is open the whole cluster hides** — the drawer owns that
   corner (its Terminal tab is exactly what the chips used to cover, and the '+ New task' trigger beside them
   hides for the same reason), and the chip height collapses to 0 so the background bar reclaims the top
   slot. The `.aip`-app chip (`components/TaskChips.tsx`) shows its `projectRoot` the same way, and App.tsx
   hides it while the Code drawer is open too (`section === 'code' && code.rightSidebarOpen`). The container
   is `pointer-events:none` so only the chips capture clicks. Precedent for
  an engine-surfaced actionable block: the `modeBlocked` banner + `ask_question` chips.
  **🔴 The chips render in BOTH Code and Create mode — they read `activeEngine.proposedTasks` (the
  ACTIVE engine: the Create-domain `useChat` instance in Create mode, the Code one otherwise), NOT the
  Code engine unconditionally.** A `propose_task` call surfaces its chip whichever mode the agent runs in, so
  the rendering must NEVER be gated on `!effectiveCreateMode` (that was the Create-mode chip-not-appearing
  bug: the gate hid the chips in Create, and reading `engine` instead of `activeEngine` meant a Create-engine
  proposal added to the Create engine's state while the rendering read the Code engine's empty state). The
  OrchestratorBar IS Code-only by design (sub-agents don't run in Create), but a follow-up task is
  mode-agnostic — keep that distinction.
  **🔴 A chip's `projectRoot` is the PROJECT (main checkout), never a worktree folder.** The interception reads
  the conversation's true `projectRoot` (the main-checkout field used for sidebar grouping), NOT `run.projectRoot`
  (the turn's effective working root, which is the worktree folder `convo?.worktreePath ?? conversationRoot` when
  the chat is isolated). Storing the worktree path would make the chip target an ephemeral folder that vanishes
  on merge; Starting it later would let `createWorktree` build a worktree-of-a-worktree off the dead path and
  surface a bogus sibling "project" (e.g. "chat-oss-e6215a81"). The shared `proposeTask` callback (used by BOTH
  the agent tool and `NewTaskPopover`) runs every `projectRoot` through `resolveProjectRoot`, which is a no-op for
  a normal main-checkout root and walks a `…/.chatoss/worktrees/<name>` path back to its main checkout — so a
  worktree-path projectRoot can never be stored on a chip, regardless of caller.
  **Scoped to Code only, deliberately** — Chat and Kanban track follow-ups on Kanban boards when the user
  @-attaches one (`create_card` etc.); cross-repo coding work belongs on `propose_task` chips instead. A
  second "propose a task" tool in those sections would be a redundant, weaker path to the same outcome. Code
  needed a NEW mechanism because a Code follow-up is a coding task bound to a project folder, not a board card.
- **The USER can also create one of these chips directly — `NewTaskPopover.tsx`, the "+ New task" trigger
  beside the editor-panel toggle in the shell's top-right corner.** A small form (Title, Description, a
  Project `<select>` seeded from `recentProjects`) that calls `engine.proposeTask(title, description,
  projectRoot)` — the same de-dupe-by-title+project logic the `propose_task` tool handler uses (both now
  call one shared `proposeTask` callback in `useChat.ts`), so a user-made chip is indistinguishable from
  an agent-made one (identical `.code-task-chip` rendering, Start/Dismiss). **Portaled to `document.body`
  and positioned via a measured rect** (`position: fixed`, mirrors `CodeSidebar`'s `.code-ctx-menu`) —
  anchoring it as a normal `position: absolute` child of its own trigger (rather than the shared corner
  container) left the file-tree drawer's content visibly peeking out past the popover's right edge, since
  that trigger isn't flush with the true corner (the editor-panel toggle sits to its right). If you add
  another floating panel off this corner, measure `.code-window-controls-right`'s rect, not the specific
  trigger's own rect.
- **Shell grid keeps the chat usable + the drawer is a window-drag handle.** The shell is a 3-col grid
  `[sidebar | chat | drawer]` (`.code-shell`). The chat column has a **hard minimum** (`--code-chat-min`,
  440px — enough to hold the composer's control row without the pills/model-picker overlapping); the drawer
  track is `minmax(0, var(--code-right-w))` so it **yields** to that minimum rather than overflowing the
  window. `CodeSection` also derives an **effective** drawer width = `min(preferred, window − sidebar −
  CHAT_MIN)` (recomputed via a `resize` listener + on sidebar toggle) so the drawer never *renders* past
  that minimum — which keeps the **resize handle pinned to the drawer's edge** (the handle is positioned at
  `right: var(--code-right-w)`, so a drawer that the grid silently shrank would detach it). The user's
  **preferred** width is preserved (stored), so widening the window / collapsing the sidebar restores it.
  ⚠️ `SIDEBAR_W` (300) and `CHAT_MIN` (440) in `CodeSection.tsx` mirror `--code-sidebar-w` / `--code-chat-min`
  in `code.css` — keep them in sync. The drawer's **top strip is a window-drag region** like the other
  sections: `data-tauri-drag-region` on the file-tree `.panel-header` (FileTree.tsx) and on an empty
  `.code-tabstrip-drag` filler in the tab strip (WorkArea.tsx). Only those carry the attribute, so the tabs
  and file rows stay clickable; never put it on the file list or the editor (it would hijack clicks/selection).
- **Git branch picker** (`BranchPicker.tsx`, in the composer footer beside the project selector — restyled as
  plain footer text with an **upward** popover): shows / switches / creates branches via Rust commands
  `git_list_branches` / `git_checkout_branch` / `git_create_branch` (`main.rs`, run with
  `std::process::Command` in the open `ProjectRoot`, discrete argv — no shell-injection; tagged errors
  like `NOT_A_REPO:` / `DIRTY_TREE:` / `BRANCH_EXISTS:` parsed by `classifyGitError`). Renders nothing for
  a non-git folder (or in the browser preview — no desktop bridge), and refreshes on window focus **and on
  the `chatoss:git-refresh` window event** — dispatched after **every `run_command`** (so an agent
  `git checkout -b` shows up immediately, not after a focus event) and after the **project root is set**
  (`useCodeSession`, in the `.finally` of `setDesktopProjectRoot`, so switching folders re-points the picker
  *after* Rust's `ProjectRoot` updates — the git commands run against that single managed root, no cwd arg).
  It also clears `info` on `projectRoot` change so a switch never flashes the previous repo's branch.
  `git` is resolved through a login shell (`git_bin`, cached in a `OnceLock`) because GUI apps launch with a
  minimal PATH.

- **Worktrees (parallel working folders on one repo)** — `useChat.ts` engine: `createWorktree` /
  `removeWorktree` (leave) / `mergeWorktree` (finish) / `deleteWorktree` (discard) / `resumeWorktree`,
  driven from the composer footer. A chat enters a worktree via the footer's **New worktree** button
  (`createWorktree` → `gitWorktreeAdd`): a new folder `.chatoss/worktrees/<projectName>-<shortId>` on a
  fresh `chatoss/<…>` branch is created, and the conversation stores `worktreePath`/`worktreeBranch`/
  `worktreeBaseBranch`/`worktreeName`. While IN a worktree the footer shows **Merge / Leave / Delete**
  (gated on `worktreePath`); when NOT in one it shows **New worktree** (or **Resume worktree** if
  `lastWorktreeBranch` is set). `serializeProject` swaps the chat's `projectRoot`/`Root`/`cwd` to the
  worktree path, so two chats on the same repo are on different branches at once without touching each
  other's files. The footer pills and the `chatoss:git-refresh` window event refresh the picker after
  every `run_command` and after each worktree op.
  - **🔴 `createWorktree` refuses a worktree-of-a-worktree.** A worktree is always created off the repo's MAIN
    checkout, never off another worktree folder. The guard detects a `projectRoot` that is itself under
    `.chatoss/worktrees/` (the signature of a stale proposed-task chip that carried the worktree folder as its
    project) and runs it through `resolveProjectRoot` to recover the main checkout (the dir that CONTAINS the
    `.chatoss/worktrees/` tree), correcting the conversation's `projectRoot` and creating the worktree THERE.
    Without this, `git worktree add` inside a dead/stale worktree path surfaced the result as a bogus sibling
    "project" named after the worktree folder. `startProposedTask` applies the same `resolveProjectRoot`
    normalization to a chip's stored `projectRoot` before opening it, so an already-created stale chip Start
    lands in the real project instead of a vanished folder.
  - **🔴 Merging/leaving a worktree is a dedicated agent tool, NOT raw git.** `merge_worktree`
    (`MERGE_WORKTREE_TOOL`, schema in `lib/codeTools.ts`, dispatched in the `streamAssistantReply` loop)
    calls the engine `mergeWorktree` via a ref; `leave_worktree` calls `removeWorktree`. Both are
    **Agent-mode only** (advertised in the `!readOnly` branch of `assembleCodeTools`; the `GIT_WORKTREE_HINT`
    prompt is Agent-only too). They exist because the agent's `run_command` cwd IS the worktree folder —
    hand-rolling `git worktree remove` on it deletes the shell's own working directory, so every
    subsequent command fails ("the directory is gone"), AND the app's worktree state goes stale (the
    footer hung on a dead `worktreePath`, showing Merge/Leave/Delete with no branch). The dedicated tools
    run git in the MAIN checkout (via the engine) and keep `worktreePath` in sync, and they `endTurn`
    after a clean merge/leave so the NEXT turn re-roots to the parent branch (exactly "merge and be back
    in the parent branch"). On a **merge conflict**, `mergeWorktree` returns `{ ok: true, handoff: true }`:
    it spawns a Merge agent in a NEW conversation on the parent branch (repo left in a merging state) and
    KEEPS this chat's worktree intact; the tool loop reports that to the agent and stops (it does NOT
    claim "merged & left"). **Do not regress:** the agent must keep using `merge_worktree`/`leave_worktree` for these ops — never raw `git worktree remove`/`git merge`/`git checkout` on the worktree.
  - **Stale-worktree reconciliation** (`reconcileWorktreeForConversation`): a worktree folder can vanish
    out-of-band (Finder delete, crash, or an agent that ignored the rule and ran `git worktree remove`).
    The callback asks `gitListWorktrees` for the real list and clears the conversation's `worktreePath`
    (preserving `lastWorktreeBranch` for Resume) if the path is gone, so the footer falls back to the
    main checkout. It runs **once on mount** for every persisted conversation AND **after every
    `run_command`** for the active one (fire-and-forget via `reconcileWorktreeRef`) — so a raw-git
    removal can never leave the footer stuck. The ref is declared ABOVE the callback it points at (not
    below — a `const` used before its declaration is a TDZ crash); keep that ordering if you touch it.
  - **`mergeWorktree` order of operations (data-loss fix): COMMIT → MERGE → REMOVE.** Commit any
    uncommitted work in the worktree FIRST (the old force-remove-first silently destroyed an agent's
    uncommitted edits), then merge the branch into the parent via Rust `git_merge_branch` (checks out
    the parent in the main root, `git merge --no-ff`), then remove the folder only on a clean merge.
    A conflict keeps the worktree on disk and recoverable.
  - **🔴 Dirty-destination handling (the "pre-merge overwrite abort" fix) — `git_merge_branch` (Rust)
    + `mergeWorktree` (engine) + `WorktreesPage.handleMerge`.** The MERGE step used to abort BEFORE the
    merge started when the **destination (parent) checkout had uncommitted edits to a file the merge
    would touch**: git's pre-merge guard fires `error: Your local changes to the following files would
    be overwritten by merge` and stops — this is NOT a merge conflict (no conflict markers, no merging
    state), so the Merge agent never spawned and the user saw a raw error. The fix lives in the Rust
    `git_merge_branch` command (shared by BOTH merge flows — the engine's `mergeWorktree` AND the
    Worktrees page's low-level `gitMergeBranch` call), which now:
    1. Computes the files the branch brings in (`git diff --name-only <merge-base>..<branch>`) and
       intersects them with the destination's dirty files (modified + staged + untracked, via
       `git status --porcelain`) — **only the overlap**, not every dirty file, risks an overwrite.
    2. `git stash push -u -- <overlap>` stashes exactly those files (the `-u` covers untracked files
       the merge would add), preserving the user's in-progress work out of the working tree.
    3. Checks out the parent + `git merge --no-ff`. If the **merge itself** conflicts, it does NOT pop
       the stash onto a conflicted tree — it leaves the stash safe (`stashPending=true`) and reports
       `conflictKind:"merge"` (repo in a merging state) so a Merge agent resolves the merge, then pops
       the stash afterward (the Merge-agent prompt gains a "run `git stash pop`, resolve if it
       conflicts, commit normally" step when `stashPending`).
    4. On a **clean merge**, `git stash pop` restores the stashed work on top. If the pop conflicts
       (the merge changed the same lines the stashed work changed) that is a REAL conflict →
       `conflictKind:"stash_pop"` (the merge is committed; the repo is NOT in a merging state) → a
       Merge agent resolves the conflict markers + a NORMAL `git commit` (NOT `git commit --no-edit`
       for a merge — there is no MERGE_HEAD). The conflict's stash entry is dropped (the conflicts are
       in the working tree) so the agent won't re-pop and re-conflict.
    The stashed work is **never silently lost**: if anything between the stash and a successful merge
    fails, the Rust side pops the stash back (or leaves it in `git stash` + surfaces the error) before
    returning. `git_merge_branch` now **returns `MergeResult` on conflict instead of throwing
    `MERGE_CONFLICT:`** — the result carries `conflicts`, `conflictKind` (`"merge"`/`"stash_pop"`),
    `stashedFiles`, and `stashPending`; other git errors still throw tagged `GIT_ERROR:`. The engine
    builds the Merge-agent prompt per `conflictKind` (the mid-merge and stash-pop resolution steps
    differ — see above) and returns a `stashNote` (user-facing) on both the success and handoff paths
    so the agent (and the footer's `worktreeNotice` / the Worktrees page's `setNotice`) can tell the
    user their in-progress destination work was preserved. The TS `MergeResult` (`lib/desktop.ts`) and
    both callers were updated to the result-based contract. **The Merge agent triggers ONLY on a real
    conflict** (mid-merge `conflictKind:"merge"` or stash-pop `conflictKind:"stash_pop"`) — the
    pre-merge dirty-destination abort no longer reaches the user as a raw error; it's absorbed into the
    stash→merge→pop flow.
  - **🔴 Stuck-index auto-recovery (the "failed merge cascades" fix) — `recoverStuckGitIndex`
    (`useWorktreeOps.ts`) + the auto-resume effect (`useChat.ts`).** A previous sub-agent merge that
    conflicted (and whose Merge agent failed to resolve it, or was interrupted) leaves the **parent git
    index** in a merging state with unmerged paths (`git status` shows "Unmerged paths" / `UU`/`AA`/`DD`/…
    entries). Once that happens, `git merge --no-ff` refuses to run ("you need to resolve your current
    index first"), so **EVERY subsequent sub-agent merge cascades into failure** and the work has to be
    redone. The fix runs `recoverStuckGitIndex(root)` BEFORE each merge: it reads `git status --porcelain`
    in the main checkout, and if it finds unmerged paths it runs `git reset --merge` (with a `git reset`
    fallback for stubborn conflicts) to clear the conflicted index state WITHOUT losing committed work.
    It is wired in two places: (1) `mergeWorktree`'s own Step 1.5 (per-merge self-heal), and (2) the
    auto-resume effect's batch-level pass (once before the whole merge loop, in the orchestrator's
    project root). The recovery is best-effort — a failure just proceeds and lets the merge surface the
    real error. Also in the auto-resume effect: a `failed`/`stopped` sub-agent whose `filesChanged`
    shows real work on disk is treated as `done` and merged instead of respawned (the "verify work on
    disk before respawning" rule — don't redo already-done work), and a `check_subagent` probe that
    THROWS degrades to an error line in the signal instead of escaping the IIFE — the IIFE runs after
    the pending list was cleared, so an unhandled rejection there would strand the resume forever.
- **🔴 The finished signal is delivered at INJECTION time, not decision time (`useChat` auto-resume
  IIFE + `planSignalDelivery` in `turn/resumeSettle.ts`).** Minutes of async work separate the
  'resume' decision (which clears `pendingSubagentsRef`) from the `runTurn` that injects the
  "All N sub-agents have finished" signal: per-sub `check_subagent` git probes, the worktree merges,
  and the post-merge verification gate. A user message arriving in that window started its own turn
  (nothing queued or guarded it — the pending list was already empty), and the old code injected
  ANYWAY with the history captured at decision time; `runTurn` REPLACES the conversation's messages
  with `[history, userMessage, assistantMessage]`, so the user's in-flight turn was CLOBBERED —
  their message vanished from the transcript and the signal turn raced it (the 2026-08-31 incident:
  the user poked the orchestrator during the gate, the poke turn spawned a fix sub-agent, and five
  seconds later the stale-history injection wiped the poke turn entirely). The fix re-reads the
  conversation for history AND re-checks `runsRef` at injection time: a live turn → the signal is
  QUEUED (`queuedRef`, drained by the live turn's finally as the next turn) instead of racing it;
  no live turn → inject with the fresh history. `planSignalDelivery` is the pure, unit-tested half.
- **🔴 That same minutes-long window must SHOW what it is doing — `resumePhase`, NOT
  `waitingForSubagents` (`turn/resumePhase.ts` + `useChat` auto-resume IIFE).** The window above is
  also a UX bug in its own right: the gate decides 'resume' and IMMEDIATELY calls
  `setWaitingForSubagents(null)`, so the "Waiting for N sub-agents…" indicator disappears and the
  transcript shows only the generic "Working…" for the stuck-index recovery, the `checkSubagent`
  probes, the serialized merges, and the verify gate (`VERIFY_GATE_TIMEOUT_MS` per run PLUS an
  unbounded wait on `acquireVerifySlot`). For a 3-agent batch that is ~2.5-5 minutes of apparent hang
  — reported by the user as "it takes what seems like 5 minutes… the user may think it is broken."
  **The trap: you cannot store a phase label in `waitingForSubagents`.** A separate effect (commented
  "the AUTHORITATIVE source of the 'Waiting for N…' indicator") DERIVES that state from
  `runStatusById` + the `orchestratorSubagents` registry and CLEARS it whenever no pending
  orchestrator has a running sub-agent — and by merge time `pendingSubagentsRef.current[orchId]` is
  `[]`, so it clobbers anything you put there on the very next render. So the engine keeps a
  SEPARATE `resumePhase` state, written only by the resume IIFE, exposed on the engine, and rendered
  through the SAME `WorkingIndicator`. `pickWorkingLabel` is the single precedence rule that
  guarantees the two never both paint (a live `waitingForSubagents` always wins, which also handles a
  resume turn that re-parks on repair sub-agents). The IIFE's `.finally()` releasing the phase is
  load-bearing — this engine's recurring defect is UI state set before an `await` with no cleanup
  guard — except when `phaseHandedOff` is set, where the resumed turn's own promise clears it.
  `reconcileRunStatus` also excludes an orchestrator mid-resume, or a pane re-mount clears its
  'running' and the whole indicator vanishes. Labels are capped at 45 chars by
  `turn/resumePhase.test.ts` (the row is `label … elapsed | tools | tokens` in a ~500px pane), and
  that test also carries source-text WIRING guards, because the two ways this breaks (the render side
  reading `waitingForSubagents.label` directly again; the IIFE losing its `finally`) are invisible to
  `tsc`. Same file: `planVerifyGate` skips the verify gate when NOTHING landed on the parent branch
  this batch (`mergeLandedWork` — a conflict handoff or an unreadable `git diff base...branch` count
  both count as landed, so an unknown never causes a false skip), and the skip is reported to the
  orchestrator rather than silent.
- **🔴 A parked orchestrator survives a web-view restart / relaunch (`turn/reloadRecovery.ts` + the
  recovery block in `useChat.ts`, v1.29.2).** The incident (owner, 2026-10-19): macOS killed the window's
  web content process while an orchestrator was parked on three sub-agents. Every turn died at once and
  everything the auto-resume lived on is in memory (`pendingSubagentsRef`, every run status, the watched
  snapshot) — so the orchestrator idled until the user typed "did you finish?", and only then found all
  three had died without committing. Worse, nothing could tell a DEAD sub-agent from a FINISHED one: the
  mount re-derive stamps every sub-agent `done`, and `check_subagent`'s text classifier says `done` for any
  non-empty reply without a failure marker.
  - **What the fix is built on.** SQLite already holds the evidence: a sub-agent's in-flight assistant
    message is persisted ~1/s while it streams WITH `turnLive` set, and every normal turn end (finish, catch,
    stop) clears it — so "not running now, yet its last assistant message still has `turnLive`" IS a dead turn.
    What was missing is the park itself, so the orchestrator now carries a durable
    **`subagentWait = { ids, at, owner:{win,epoch}, recoveries }`** (`CodeConversation`, written by
    `parkOnSubagents`, in SQLite with the conversation).
  - **🔴 Where the record ends is load-bearing.** It is erased where the engine ends the wait — `stop()`,
    `sendQueuedNow`, and where the finished signal is DELIVERED (the queued path and the injected turn) —
    and deliberately NOT at the resume DECISION: the settle (probes → merges → the verify gate) takes
    MINUTES after the in-memory pending list is cleared, and a page that dies inside it must still find the
    batch and re-arm it. A guard pins that no `clearSubagentWait` sits between the decision and delivery.
  - **Who owns a park, and is that owner dead? — no new Rust.** `owner` = this window's label + a
    per-page-load `PAGE_EPOCH` (`lib/runOwner.ts`; the label comes from the async window API, NOT
    `windowLabel()`, which caches a wrong 'main' in a fresh window). `isOwnerDead`: this window + a different
    epoch → my dead predecessor; this window + my epoch → alive; ANOTHER window → alive while it exists
    (`getAllWindows`), dead only when it provably does not, **unknown = alive** (guessing a live run dead
    starts a second copy of it). So a park another live window runs, or this very page runs, is never touched.
  - **The policy (`planRecovery`, pure).** `continue` = the boot was a web-view restart of THIS window
    (`whenWebviewRestartKnown()` — App's restore effect asks Rust ONCE per boot and publishes the answer),
    the backend is ready, and the batch was recovered fewer than `MAX_AUTO_RECOVERIES` (2) times (a batch that
    keeps killing the page must not be relaunched forever): the interrupted sub-agents are continued on
    their OWN conversations (same history, same worktree — NOT a respawn; the time-box-nudge primitive) and the
    orchestrator is re-parked on them so the normal auto-resume finishes the batch. `rearm` = nothing was cut
    off but the orchestrator never heard: re-park so the settle runs. `offer` = a cold relaunch (starting
    agents / merging into the user's repo at launch is a surprise, not survival), a spent budget, or a
    backend that is down: a **Resume card** (`message.interruptedBatch`, `pane/InterruptedBatchCard.tsx`) on a
    notice-only assistant message — never silence. `wait` = stubs not hydrated or the backend still probing;
    retried when `chat.ollamaState`/`chat.models` change, abandoned for a card after 20 s.
  - **Interrupted is never `done`.** Recovery finalises the dead message (clears `turnLive`/`runningTool`,
    appends a note that STARTS with the engine's own `_Stopped._` marker — so `check_subagent`, the
    transcript status, the continue-candidate scan and the settle path ALL classify it `stopped` with no change
    to any of them; a guard pins that those sites still key on that substring) and stamps the registry
    `stopped` + `interrupted:true` (`SubagentRef.interrupted`, dropped again by `reviveSubagentRegistry`). The
    finished signal and the failure reason then say "interrupted … did NOT finish and did NOT fail"
    (`interruptedDetail`, `composeFinishedStatusLine({interrupted})`).
  - **Four traps the implementation steps around (each pinned by a mutation-checked wiring guard).**
    (1) **`runTurn` REPLACES a conversation's messages with `[history, user, assistant]`** — the dead turn is
    finalised IN the history handed to it (`finalizeInterruptedMessages`), or a patch to state alone is
    overwritten by the stale snapshot. (2) **A terminal registry entry outranks a live `running` status in the
    completion gate** (`effectiveStatus`, which is how a user Stop shows instantly) — so the order is registry
    `running` → statuses `running` → wait armed → turns started, or the orchestrator is "resumed" on
    sub-agents that are about to run. (3) **`chat.models` is empty after a boot and `/api/tags` carries no
    capabilities** (they arrive with the `/api/show` enrichment) — `runTurn` derives `toolsEnabled` from them,
    so a turn started too early runs a sub-agent with NO TOOLS: `backendStateFor` requires the model listed AND
    its capabilities loaded. (4) **A minted message id lets two windows each write the card** (after a
    relaunch the leader sees a not-yet-reopened window's park as dead while that window recovers it too) — the
    notice/card id is DERIVED from the park (`recoveryMessageId`) and appending is idempotent on it.
  - **Tests:** `turn/reloadRecovery.test.ts` simulates the reload on the pure modules (today's decision engine
    resumes nothing from an empty pending list; the planner finds the batch; the original `planOrchestratorResume`
    then takes over) plus ~30 wiring guards — a guard that was never seen failing is not a guard, so
    each was mutation-checked (27 source mutations, all caught). `lib/webviewRestart.test.ts` pins the verdict
    store (an answer that never arrives resolves to "not a restart" — the SAFE direction), `subagentRevive.test.ts`
    the flag drop.
  - **Not covered (stated so nobody assumes):** an orchestrator whose OWN turn died mid-stream (not parked) —
    still "message it to continue" (the v1.29.1 notice); a queued finished-signal lost when the user pokes the
    orchestrator during the minutes-long settle AND the page dies before that turn ends (accepted, documented
    at the queue branch); terminal (Launch) agents; background commands (`agent_exec`) a dead sub-agent had
    running (their results are lost with the page).
- **🔴 Read-only orchestrator work is allowed while sub-agents run (`turn/orchestratorGuard.ts`).**
  The orchestrator guard used to bounce EVERY tool outside `ORCHESTRATOR_ALLOWED_TOOLS` while any
  sub-agent was pending — including `read_file` / `list_dir` / `search` / read-only `run_command`,
  even though the Orchestrate prompt promises the full READ-ONLY toolset — so an orchestrator
  waiting on a sub-agent literally had nothing it was allowed to do (the "checked the list then
  went silent" incident turn). `orchestratorCallAllowedWhilePending` narrows the isolation rule to
  its mutating half: reads cannot race a sub-agent's edits (each sub-agent works in its own worktree
  until the engine merges it), so read-only file tools and non-mutating commands (grep, find,
  `git status`, `git log`) pass; edits, writes, and repo-changing commands (`git commit`, installs)
  stay blocked while pending — a parent-branch commit mid-auto-merge is exactly the clash the guard
  exists to prevent. The first-action gate (`isOrchestratorMutatingCall`) is unchanged and lives in
  the same module, so the two classifiers can't drift.
  - **🔴 Worktree lifecycle cleanup (the "orphaned worktrees" fix) — don't regress.** Three mechanisms
    tear down a worktree (folder + `chatoss/` branch) so it can never be orphaned:
    1. **`deleteConversation` is async** and force-removes the worktree folder + deletes its branch
       *before* dropping the conversation from state. Before this it was a one-liner that just filtered
       React state, so deleting a chat (or removing its project — `removeProject` calls it in a loop)
       left the worktree folder and branch on disk forever. Call sites fire-and-forget the returned
       Promise (the conversation is removed once the git cleanup lands); prefer `await` where you can.
    2. **`newChat` abandons an empty chat's stale worktree** when re-binding to a *different* project.
       The reuse-an-empty-active-chat path used to re-bind only `projectRoot` and leave the worktree
       state pointing at the old project — so clicking "New worktree" in project A, never starting a
       conversation, then switching to project B left a dead worktree on A AND let a worktree be created
       in the wrong project. Now it force-removes the old worktree (using the OLD root, where it lives)
       and clears all worktree state before the re-bind. The chat is empty, so there's nothing to lose.
    3. **The worktree janitor (`worktreeJanitor.ts`) — replaces the old orphan-branch sweep, and owns
       EVERY ChatOSS-made worktree, not just `chatoss/` branches.** The old sweep (project open only)
       deleted a `chatoss/` branch with no folder and no chat, could not see a GitHub **squash** merge,
       never looked at PR-review checkouts (detached, no branch), kept a worktree forever once ANY chat
       pointed at it, and the Worktrees page's own prune was squash-blind too — so `.chatoss/worktrees/`
       silently grew to tens of GB (every checkout carries its own `node_modules` / build output). Now:
       one policy, two entry points — `planJanitor` (a pure plan; every git/FS effect is an injected
       port) → `applyJanitorPlan` (re-checks each item immediately before acting). `AUTO_POLICY` runs in
       the background; the Worktrees page's **Clean up…** runs `MANUAL_POLICY` behind a confirm dialog
       listing every removal with its size and reason.
       - **What it may touch is decided in ONE place:** `isOwnedWorktreePath(path, main)` = strictly
         UNDER `<main>/.chatoss/worktrees`. Everything else — `.claude/worktrees/agent-*`,
         `.cursor/worktrees/*`, a `git worktree add` the user ran — is *foreign*: listed, sized and
         reported, **never removed by the janitor**. The Worktrees page labels rows "Outside ChatOSS"
         with the same function, so the page and the sweep can never disagree about ownership.
       - **"Merged" = ancestry → `git merge-tree --write-tree` (git ≥ 2.38) → patch-id** of the net
         diff against `git log -p <merge-base>..<base>`, so a squash-merged branch is recognised. Every
         layer's failure (error, timeout — a timed-out call is "unknown" even if it printed nothing and
         said exit 0) means "unknown", never "yes" (an old git degrades to the patch-id layer; a branch
         merged as separate cherry-picks of pieces is then simply kept). 🔴 `git patch-id` IGNORES
         WHITESPACE, so two different changes can share an id (dedent vs re-indent a line in Python/YAML):
         an id match only NOMINATES a commit, and `sameDiffVerbatim` then requires the branch's net diff and
         that commit's diff to be identical as text (`normalizePatch` drops only `index` lines and hunk
         positions; a trailing `\r` counts). Verbatim comparison is version-independent on purpose —
         `git patch-id --verbatim` needs git 2.40 and this Mac's PATH has 2.23. `--binary` keeps two
         different binary edits from sharing an id.
       - **Safety rules — don't loosen them** (each is a REAL-git test in `worktreeJanitor.test.ts`; the
         2026-12 adversarial review found every one of these as a data-loss path in the first draft):
         1. **`??` is work, not build output.** `git status` lists build output only when it is NOT
            gitignored, so an untracked entry is usually someone's new file. `decide` keeps the worktree
            unless EVERY untracked entry is plainly generated (`isDisposableUntracked`: a wholly-untracked
            folder whose OWN name is a tool-generated dir — `dist/`, `node_modules/`, `target/`,
            `DerivedData/`… — or an OS/tool litter file such as `.DS_Store`). No list at all ("could not
            tell which files") keeps it too. Auto AND manual: the dialog being confirmed is not a licence to
            delete a file the user never committed. 🔴 Judge the entry's OWN last segment, never a parent's
            name: git prints `build/release-tools/` for a new folder inside a TRACKED `build/`, and that
            folder is someone's work. `build`, `out`, `pods`, `.idea`, `.vscode` and `*.log`/`*.swp`/`*.orig`/
            `*.rej`/`*~` are deliberately NOT on the list (tracked scripts live in `build/`; a vim buffer
            or a `.rej` is unsaved work) — such a worktree is simply kept. `readStatus` passes
            `--untracked-files=normal` so a user's `status.showUntrackedFiles=no` cannot hide a new file
            from the check (or from git's own refusal).
         2. **Never remove a worktree that CONTAINS another registered worktree that is staying.** `git
            worktree remove` deletes recursively and `.chatoss/` is excluded in the shared
            `info/exclude`, so git calls the parent "clean" and takes the nested worktree's edits with it.
            Plan time demotes such a removal to "kept" (cascading upward to a fixpoint,
            `keepParentsOfStayingWorktrees`); apply time re-checks against the live registration list.
         3. **A plan is minutes old — apply re-checks everything the verdict rested on** and keeps
            whatever moved. A plan is only DATA, so apply first re-proves the boundary itself: the path is
            still strictly under `.chatoss/worktrees`, git still lists it, and it is not the main checkout
            (a hand-built plan naming `.claude/worktrees/agent-1`, the main repo, or an unregistered stray
            folder removes nothing). Then: the worktree became the open chat's (`ports.live().activePaths`), a chat now
            claims it or one was used inside the idle window (`live().chats`, the union of EVERY engine's
            chats; `null` = cannot say = remove nothing), its branch tip moved (`removal.branchTip` is
            pinned at plan time), its checked-out commit moved (`removal.headSha`, read FIRST at gather
            time — before the status/containment calls that justify the verdict — and `decide` keeps a
            worktree whose HEAD could not be read), `git status` is re-read for EVERY removal (tracked
            edits, or a new file that is not plainly build output, appeared). A review/detached checkout
            (no branch to carry the work) is also re-checked for "its commit is still on another ref".
            The idle window for the claimant check follows `plan.mode` (a manual plan applied with the
            automatic window would refuse every chat idle <7 d). `--force` is used only when the tree is
            untracked-only AND every entry is disposable (or it is a review checkout — a read-only view of
            someone else's PR; it is force-removed even with stray untracked files, pinned by a test).
         4. **An orphan `chatoss/*` branch (no folder, no chat) is deleted only when its tip is merged
            into a base branch (`for-each-ref --merged`) or reachable from another ref** — a chat deleted
            after "leave worktree" keeps its branch "so the work is preserved", and a branch holding the
            only copy of some commits is never deleted (`plan.keptBranches` says so, the dialog and the
            "nothing to clean up" notice repeat it). A squash-merged orphan simply stays: a stale ref
            costs nothing, a wrong delete costs work. Apply re-checks the tip and live chats too.
            🔴 "Reachable from another ref" must EXCLUDE every ref that is itself going away: the branch
            itself, the `chatoss/*` branches leaving WITH their worktrees, and the orphans already approved
            this pass — otherwise two orphans stacked at one tip each see "the other one holds it" and
            both are deleted (the only copy gone). `PlannedBranchDeletion.basis` says why a branch is
            deletable (`'merged'` = into a base branch, stays true; `'elsewhere'` = another ref holds it,
            can move) and apply re-runs the exclusion check for every `'elsewhere'` deletion.
         5. **No global `git worktree prune`.** It also drops the registration of ANY worktree whose
            folder is missing right now — a user's worktree on an unmounted drive included.
            `git worktree remove` already deregisters exactly what it removes.
         6. **Ignored files go with the folder** (`node_modules`, `target/`, DerivedData — the bulk of what
            is reclaimed — but ALSO a gitignored `.env` or local sqlite file): that is what `git worktree
            remove` does and the janitor does not try to out-guess it. The Worktrees page says so before
            the user confirms. (Pinned by a test so a change is deliberate.)
         Known limit (deliberate, documented): apply does not re-PROVE a "merged" verdict. If the base
         branch is rewritten backwards (a hard reset / force-push of `main`) in the minutes between plan
         and apply, a branch that was merged into the old base can still be deleted. The deleted tip sha is
         in the report (`git branch <name> <sha>` restores it) and the branch-tip / HEAD pins still hold.
         Also: removal is non-forced by default. A worktree a chat still claims loses only its FOLDER
         (branch + conversation survive, so Resume still works), and only once that chat has been idle
         (auto 7 d / manual 1 d) AND the work is merged AND the tree is clean. A PR-review checkout goes
         once its lease is idle (auto 3 d; past the 4 newest, 1 d) and its commit is reachable from another
         ref. Branch deletion is `chatoss/*` only (plus a review checkout's stray branch whose tip is on another ref — named after the FOLDER via `reviewCheckoutBranch`: `pr-<n>-review` or a parallel lane's `pr-<n>-review-<conversation>`; v1.34 derived it from the PR number and left every lane's branch behind)
         and the deleted tip sha is kept in the report so it can be restored. Every ref passes `isSafeRef`
         (no `..`, no leading `-`) before it reaches a git argv. Nested worktrees are removed deepest-first.
         A pass inspects at most `JANITOR.MAX_INSPECTED` (80) worktrees, longest-idle first; the rest is
         reported as `plan.uninspected` and the page says "run it again".
       - **🔴 Every engine publishes its chats.** Chat, Kanban, Code and Create each run their own
         `useChat` + `useWorktreeOps`, each with its own conversation list. Who OWNS a worktree is a fact
         about ALL of them, so `worktreeJanitorApp.ts` keeps a registry (`registerJanitorChatSource` /
         `snapshotChatSources`) and the janitor works from the union — a sweep that read only its own
         engine's chats would see another engine's worktree as unowned and (merged + idle) remove its
         folder. With NO source registered it refuses to run. A new `useChat` instance that can own
         worktrees must register (`useWorktreeOps` does it).
       - **Scheduling.** `runAutoJanitor` runs ~8 s after a project opens and is re-asked hourly while the
         app stays open (`JANITOR_RECHECK_MS` — a desktop app left running for weeks used to never sweep);
         `worktreeJanitorState.ts` throttles a real run to once per project per 6 h (localStorage; the slot
         is CLAIMED before scanning, so two engines in the same tick don't both scan) and keeps the last
         report for the Worktrees page's "Last cleanup" line. The report lists the chats whose folder it
         retired and `clearChatWorktrees` (`worktreeJanitorApp.ts`) tells the engine that OWNS each chat —
         whichever engine ran the sweep, or opened the Worktrees page, may not be the chat's — so no footer
         keeps a dead `worktreePath`. `queueWorktreeGit` is module-level, so every engine's removals share
         one queue against the same repo.
       - **Tests.** `worktreeJanitor.test.ts` runs the real policy against REAL temp git repos (squash,
         whitespace collision, binary edits, cherry-pick, nested, detached, foreign, dirty, untracked
         source, claimed, orphan branches, stale plans); `JANITOR_TEST_GIT_DIR=<dir>` pins the suite to a
         specific git (this Mac has git 2.23 first on `PATH` and Apple's 2.54 behind it — both must pass).
         Mutation-check changes to the safety rules (apply ONE small break to `worktreeJanitor.ts`, run
         the suite, it must fail — back the file up byte-for-byte and verify the checksum afterwards,
         never `git checkout` a file with uncommitted work; and start each mutation from a CLEAN copy: a
         mutation run that died half-way once left its break in the sandbox and every later "killed" was
         meaningless). The suite creates thousands of repos and leaves `janitor-test-*` dirs in the temp
         folder when an assertion aborts it — delete them, they make Spotlight and the machine crawl. `worktreeRows.test.ts`, `worktreeJanitorState.test.ts`, `reviewCheckouts.test.ts`
         cover the page logic, throttle and leases.
  - **Worktrees management page** (`src/code/WorktreesPage.tsx`): a branch/worktree browser reached
    from the sidebar's "Worktrees" option (just under "Open folder…"), wired into BOTH Code
    (`CodeSection.tsx`, a `view` state swaps `CodeChatPane` ↔ `WorktreesPage`) and Create
    (`AppsSection.tsx`, a `createView` state swaps `CreateSection` ↔ `WorktreesPage`) — they share the
    same `CodeSidebar` so the one menu option surfaces it in both. GitHub-branches-screen inspired: a
    left project list + a right list of **every worktree git knows about** for that project, grouped by
    who made it (`worktreeRows.ts` — `classifyWorktree` / `groupRows`: **Worktrees** = your branches,
    **PR review checkouts**, **Detached worktrees**, **Outside ChatOSS** = made by another tool, drawn
    dashed and never auto-removed). 🔴 It used to list ONLY worktrees that had a branch, so the biggest
    disk users — detached PR-review checkouts and other tools' `.claude/worktrees/agent-*` /
    `.cursor/worktrees/*` — were invisible and could not be removed from the UI. Each row shows the
    worktree folder, its **size** (measured in the background, 3 at a time, through the `path_sizes`
    command; `≥ 5.1 GB` = the walk hit its time budget), its state chips (uncommitted-changes / ahead /
    behind / current / review / outside ChatOSS), the owning chat (or "no active chat"), and actions
    (Open and Merge only when the row has a branch): **Open** (opens — or resumes — a Code
    conversation scoped to that worktree via `engine.openWorktreeInChat`, NOT a folder view; if a chat
    already claims the worktree by `worktreePath` it switches to it, else it adopts the existing
    folder+branch into a fresh conversation — no `git worktree add`), **Merge**
    (COMMIT→MERGE→REMOVE into `main` via the low-level git functions, conflict → keeps the worktree
    + surfaces the file list; the MERGE step is the same `gitMergeBranch` whose Rust command does the
    dirty-destination stash→merge→pop, so the page benefits from that fix too — it surfaces the
    stashed/restored note via `setNotice` and the conflict kind via `setError`), **Delete** (force-remove folder + branch), and a header **+ New worktree
    conversation** (the same `newChat` + deferred `createWorktree` dance as the footer). The page uses
    the low-level `git*` desktop functions directly (not the conversation-bound `engine.mergeWorktree`/
    `deleteWorktree`, which key off a conversation id) and clears the owning chat's state via the new
    `engine.clearWorktreeState(id)` afterward so its footer doesn't keep a dead `worktreePath`.
    **Disk use + cleanup** (`WorktreeCleanup.tsx` is presentational; the wiring is in `WorktreesPage.tsx`): a
    summary strip shows what ChatOSS's worktrees hold vs. what other tools' hold, the project's `tmp/scratch`
    size with **Clear old scratch…** (`scratch_prune` — only entries ≥ 1 day old; disabled while a chat in
    the project is running), and the last auto/manual cleanup (what went, and the tips of deleted branches).
    **Clean up…** = `planManualJanitor` → a dialog listing every removal (kind, size, reason, "branch X is
    deleted too", "the chat keeps its history and branch", "untracked build output is deleted"; the body says
    ignored files — dependencies, a local `.env` — go with the folder, and that leftover `chatoss/*`
    branches holding commits found nowhere else stay) →
    `applyManualJanitor`. The page no longer prunes on logic of its own: it carried a squash-blind
    `branchIsMergedIntoCurrent` prune, and an ahead/behind count that compared a branch with its own HEAD
    (always 0/0) and interpolated the raw branch name into a shell command — both gone (`isSafeRef`
    guards the one `rev-list` left). `WorktreesPage.css` defines its own tokens (`--text-soft`, `--hover`,
    status colors with dark overrides) because the first two were referenced but never defined anywhere,
    which made secondary text unreadably dim in dark mode.
    🔴 The Code app's Worktrees page is a direct grid child of `.code-shell` with NO in-flow drag strip
    above it (unlike Create, which stacks an `.apps-main-drag` 38px strip above it), so `.wt-page-head`
    needs an explicit top inset (`.code-shell .wt-page-head { padding-top:44px }`, 52px when the
    sidebar is collapsed) to clear the floating macOS traffic lights + `.window-controls` cluster —
    matching `.code-chat-titlebar` (38px / 50px) and `.code-sidebar` (padding-top:50px).

### 🔴 ENGINE UNIFICATION — the two engines, the parity ledger, and why the direction is INVERTED

**Read this before any work on "make the apps share one engine."** A Kanban card asked to "make Code
and Create apps use the built in code engine instead of the old engine that lived inside of just Code."
Taken literally that request would make the app significantly worse; here is the ground truth, measured.

**There are exactly TWO engine IMPLEMENTATIONS.** Everything else people count as an "engine" is a
caller or a different agent (the Kanban orchestrator, `KanbanChatPanel`, `ConnectChatPanel`,
`ModelPlayground`) — those are separate products, not duplicate copies of the coding loop.

| | `src/code/useChat.ts` (+ `code/turn/*`, `lib/codeTools.ts`) | `src/lib/engineService/engine.js` (+ `serviceTools.js`) |
|---|---|---|
| what | **the real engine** | `com.chatoss.engine`, the `.aip`-facing service |
| size | ~8.5k lines TS, ~150 test files | ~2.7k lines plain JS |
| runs in | the app, full host privilege | a **sandboxed offscreen iframe**, over postMessage |
| delivery | normal TS modules | a **raw string** (Vite `?raw`, see `lib/engineService.ts`) |
| callers | **Code AND Create** | third-party `.aip` apps. **Zero built-in callers.** |
| registry | `HANDLED_CODE_TOOL_NAMES` (`code/codeAgentTools.ts`) — **79 tools** | `ServiceTools.handledToolNames()` — **59 tools** |

**🔴 FACT 1 — Create is ALREADY engine-unified with Code, and has been for a long time.** `App.tsx`
builds `codeEngine` and `createEngine` from the **same `useChat` hook**; they differ only in PROPS
(Code passes `launch: launchTerminals` and the approval ports `allowedCommands`/`onAddAllowedCommand`;
Create passes `isCreate: true` and its own storage domain). The comment above `createEngine` says so
outright. So "Create runs an old engine of its own" is false — there is nothing there to migrate, and
"migrate Create first as the cheap proof" has no work in it.

**🔴 FACT 2 — the real duplication is `engine.js`, and it is a hard fork BY CONSTRUCTION.** Its own
header admits it "reimplements the built-in Code engine's core semantics." It cannot do otherwise: it is
injected as a raw script string into a sandboxed frame, so it **cannot `import` anything from `src/`**.
Nothing keeps it in step, so it drifts silently. Measured drift when this was written: **35 tools the
real engine handles that the service does not** — all 9 Launch/terminal-agent tools, the 5 sub-agent
management verbs (`check_subagent`, `list_subagents`, `message_subagent`, `stop_subagent`,
`view_subagent_conversation`), `monitor`, `check_background_task`, `append_memory`, `preview_check`,
`publish_app`, `publish_to_store`, `search_docs`, 11 Kanban verbs — **plus `repo_outline` / `find_files` / `search_files`,
which had landed in the real engine days earlier and were never mirrored.** There are also **15
service-only** names and **3 alias-drift pairs** where the two engines spell the same operation
differently (`move_column`↔`reorder_columns`, `rename_subtask`↔`update_subtask`,
`edit_label_option`↔`update_label_option`).

**🔴 FACT 3 — SO THE DIRECTION MUST BE INVERTED. Do NOT move Code or Create onto `com.chatoss.engine`.**
That would move the app's two most important surfaces from an 8.5k-line, heavily-tested engine with full
host privilege onto a 2.7k-line fork that is 35 tools behind, cannot spawn a PTY, and reaches the model
through a postMessage hop on every streamed token. Launch mode alone is unimplementable there
(no PTY registry, no xterm, no worktree lifecycle — already documented as "deliberately NOT done" under
Launch mode above). The card's GOAL — "all updates to the engine apply everywhere" — is right; its
proposed MEANS is backwards. The real engine stays authoritative; the fork is what must converge on it.

**🔴 THE GOAL, IN THE OWNER'S OWN WORDS (2026-09-04).** Do not re-derive this from the card text:

> "the point of this was to make the full Code/Create engine BE the unified ChatOSS engine used across
> all chat apps including .aip apps so that when I make an update to one, it updates everywhere. i knew
> .aip is behind, the goal was to make the Code/Create engine the unified global one and leave behind
> the .aip one. nothing should be lost. everything should still work in the end"

So `engine.js` is **not a migration target and not something to keep mirroring into — it is to be
RETIRED.** The real engine becomes the one engine, and `com.chatoss.engine` keeps its NAME and its
public contract (`runTurn` / `status` / `cancel` / `answer` / `buildSystemPrompt` / `shouldCompact` /
`compact`, plus the `engine.progress` event stream) while its IMPLEMENTATION becomes the real engine.
That is what makes "update one, it updates everywhere" structural instead of test-enforced.

**How that is actually reachable** — the key insight is that the iframe constrains the current
implementation, not the API. `apps.call('com.chatoss.engine', …)` is dispatched by the app-to-app
runtime (`lib/appToAppApi.ts`), which already distinguishes built-in SERVICE apps from installed `.aip`
apps, and **a built-in service does not have to be an iframe.** Re-implement the service as a
**host-side handler** driving the real engine's core, and `.aip` callers keep their exact API while
transparently gaining all 79 tools, Launch mode, the approval ports and compaction. Nothing about the
`.aip` contract changes; the sandboxed `engine.js` frame simply stops existing.

**PROGRESS (2026-09-04).** Phases 1–3a are DONE and on `main`; the `.aip` service already runs on the
real engine. What shipped, and the two things a future session must not undo:

- **Phase 1 — `src/lib/chatSurfaces.ts`, the surface profiles.** Each chat app declares the tool
  FAMILIES it wants. The load-bearing assertions are NEGATIVE: no non-coding surface may opt into a
  coding family, because "one engine" must not mean "one toolset" (79 tool schemas in front of every
  casual Chat message is several KB of irrelevant JSON per request).
- **Phase 2 — `.aip` apps are served by the REAL engine.** `lib/hostApiHandlers.ts` is the seam (a
  built-in service does NOT have to be an iframe); `lib/engineHostApi.ts` implements the seven exported
  methods over the live engine; `lib/engineProgress.ts` is the O(1), allocation-free-when-unobserved bus
  that keeps `engine.progress` streaming; App.tsx registers them. Two additive engine methods made it
  possible: `continueDetachedRun` (so a caller's second `runTurn` lands on the SAME hidden conversation
  and its history accumulates) and `answerConversation` (a detached run is never the ACTIVE
  conversation, so `ask_question` on it was unanswerable).
  🔴 **The seam sits AFTER the manifest check and `enforceCallerDeclaration`, never before** — a host
  handler must not be able to widen a service's surface or skip a permission. And
  `engineServedByHost.test.ts` pins the registration by reading App.tsx, because the fallback is
  **SILENT**: without it, `apps.call` quietly boots the forked iframe engine again.
  🔴 **`engine.js` is deliberately still present.** It is unreachable, but it is the rollback path —
  reverting is removing ONE registration, and that only works while the fork exists. Delete it once
  `.aip` apps are confirmed on the real engine, and retire `engineParity.test.ts` with it.
- **Phase 3a — the surface port.** `surface` / `surfaceTools` / `surfaceExecutor` on the hook, plus
  `turn/surfaceHandler.ts`. A non-coding surface is withheld the whole repo toolset; a surface's own
  verbs are advertised and dispatched by its own executor, claimed BEFORE the file-tool fallthrough (or
  a Connect verb reaches `handleFileTool` and returns "unknown tool"). `surface` defaults to `'code'`,
  and that default is asserted identical to an explicit `'code'` across all 512 flag combinations — the
  gate must be a pure addition.

**✅ PROGRESS (2026-09-07) — PHASE 3b IS COMPLETE. ALL FOUR SURFACES RUN ON THE ONE ENGINE.**
Chat, Kanban, Models and Connect now run `useChat` (renamed from `useCodeChat` — it is no longer
the Code section's hook). App.tsx lost its ~790-line inline turn loop; 5333 → 4315 lines. What
shipped, and the things a future session must not undo:

- **The pattern, per surface: a PURE surface module + a read migration + a thin adapter.**
  `connect/connectSurface.ts`, `models/modelsSurface.ts`, `kanban/kanbanSurface.ts` are pure (no
  React, no bridge) so a bare `npx tsx` test can read them; `*Storage.ts` holds the read migration;
  `use*Engine.ts` is the React binding + the boundary adapter. **The old engines
  (`useConnectChat` / `useModelsChat` / `useKanbanChat`) are deliberately still in the repo** — the
  rollback is ONE line in App.tsx, and that only works while the thing you roll back to exists
  (exactly as `engine.js` was kept through Phase 2). `lib/surfaceMigrationParity.test.ts` asserts no
  domain has BOTH engines mounted.
- **The read migration is `makeCodeStorage(domain, lsKey, adopt)`** — the widening happens as rows
  are READ, is purely additive, and is idempotent. That is what makes rollback real: the old engine
  still reads back what the new one wrote, because the only thing added is keys it does not look at.
  Verified against the user's REAL store (52 conversations, 510 stored fields, 0 drops) by running
  the actual adopters over `chatoss.db`, not a fixture — the fixtures were then written to match the
  live field set.
- **Ports added to the engine, all inert for Code/Create.** `SurfacePrompt` (the surface's own system
  prompt + live context block + its own gauge category + `extraPreamble` + `fetchMessageUrls`);
  `SurfaceTurn` — a per-turn FACTORY, replacing Phase 3a's `surfaceExecutor`, because `mutated` is
  per-turn state (an executor built once per component answers "yes" forever after the first change,
  silently disabling the self-verification pass for the rest of the session); `surfaceBoardId` (which
  board a turn acts on — a product question, not an engine one); `SurfaceConversationFields`
  (boardId / folderId) + `newChat(root, seed)` + `patchConversation`; `TurnOptions.thinkLevel`.
- **🔴 THE REGRESSION THIS ALMOST SHIPPED — a feature lost because the DESTINATION lacked it.** All
  four legacy engines fetched any URL in the user's message and folded the page into the turn. The
  Code engine does not (deliberately: a coding agent has `web_fetch` and its own doctrine). Three
  surfaces shipped without it before the gap was noticed. The general lesson: when migrating onto a
  richer engine, the risk is not what the destination does differently, it is **what the SOURCE did
  that the destination never had** — a diff of the two turn loops finds it, a test suite does not.
  `lib/surfaceMigrationParity.test.ts` is now the ledger for that class; it derives which surfaces are
  LIVE from App.tsx rather than hardcoding a list, so it cannot go stale.

**🔴 HOW CHAT WAS UNBLOCKED — THE BLOCKER WAS THE ENGINE'S OWN DECLARED DEPENDENCY.** Worth reading
before any similar migration. `useChat` declared `chat: KanbanChatProps` — the whole ~40-field
composer bundle — while reading TWELVE of those fields. That bundle is assembled ~3000 lines into
App.tsx behind a dozen model-management handlers, so an engine claiming to need it could only be
mounted after all of them; meanwhile the Chat state it replaces is read from ~line 580 by the
sidebar's recency/position machinery, **whose ordering encodes two already-fixed bugs** (the
"reported flash" and the cross-window churn absorber). It looked like an 800-line reordering of the
app's central file. It was one type: narrowing the declaration to `EngineChatProps` (exactly what is
read — `code/codeEngineTypes.ts`) made the engine mountable early and nothing below had to move.
**A widened declared dependency is not untidiness; it is coupling that dictates where a module can
live.** `KanbanChatProps` / `CodeChatProps` satisfy the narrow type structurally, so no caller changed.

Chat has **no adapter hook**, deliberately: the other three replaced hooks, Chat replaced code that
lived in App.tsx, and the sidebar reads the engine's state directly — so its engine is mounted inline
where the loop used to be. `lib/surfaceMigrationParity.test.ts` derives which surfaces are LIVE from
App.tsx, so that arrangement is pinned rather than assumed.

🔴 **An existing guard fired on this and was REWRITTEN, not silenced.** `engineParity.test.ts`
pinned "exactly TWO `useChat` instances in App.tsx". Two was never the invariant — it was the number
that happened to be true when it was written, and **a count you must edit every time the plan
succeeds does not survive the plan.** It now NAMES the expected engines (codeEngine, createEngine,
chatEngine), so a stray UNNAMED instance — mounted for the life of the app, persisting to some
domain forever — is still caught. Generalise: when a guard fires because the thing it watched
legitimately changed, ask what it was really protecting and re-express THAT.

**🔴 THE ORIGINAL BLOCKER AT PHASE 3b — MIGRATING A SURFACE IS A DATA MIGRATION.** This is what made
the four surfaces slow rather than mechanical, and it is not a wiring problem:

Each surface persists its OWN conversation TYPE in its own SQLite domain — `ConnectConversation` in
`DOMAIN_CONNECT_CHATS`, and so on. Those types are not interchangeable with `CodeConversation`:
`ConnectConversation` has no `projectRoot`, which `CodeConversation` requires (and the engine branches
on it). Each surface also builds its own system prompt (`CONNECT_AGENT_PREAMBLE` + a servers block) and
its pane consumes a slightly different engine shape (`effort`/`setEffort` where Code has
`thinkLevel`/`setThinkLevel`).

**🟢 THE PART THAT MAKES 3b TRACTABLE — the panes want almost the SAME engine.** Measured, not assumed:
`ConnectChatEngine` and `ModelsChatEngine` are **identical** — the same 26 members in the same order
(`conversations`, `activeConversationId`, `activeConversation`, `isStreaming`, `isActiveAwaiting`,
`runStatusById`, `tokenUsage`, `isCompacting`, `modelName`, `setModelName`, `effort`, `effortLevels`,
`thinkingSupported`, `setEffort`, `setActiveConversationId`, `newChat`, `deleteConversation`,
`renameConversation`, `send`, `editMessage`, `answerActive`, `stop`, `queuedMessages`, `queuedById`,
`cancelQueued`, `sendQueuedNow`, plus optional `model`/`think`). `KanbanChatEngine` opens with the same
run. `CodeChatEngine` is a SUPERSET of all of it. This is the structural proof that these are forks of
one loop rather than different designs — and it means the **pane adapter is thin**: the only real
mismatch is `effort`/`setEffort` (Connect/Models) vs `thinkLevel`/`setThinkLevel` (Code). `ConnectChatPane`
reads exactly 23 of those members, so an adapter object mapping the two naming pairs leaves the pane
completely untouched. Do NOT rewrite a pane to the Code shape — adapt at the boundary, so a rollback
is one file.

So moving a surface onto the engine ALSO rewrites where and how that app's existing conversations are
stored — **the user's real chat history**. The safe shape for each of the four (the recipe the three
completed surfaces followed):
  1. a **read** migration that widens the old rows to the engine's shape (additive, leaving the old
     rows intact so a rollback still reads them — the same reversibility rule as the SQLite migration);
  2. a per-surface **system-prompt hook** on the engine (the `surfaceTools` port's sibling);
  3. a thin **pane adapter** so the surface's pane is untouched; and
  4. verification of that surface's chats in the PACKAGED app before the next surface starts.
A wiring bug shows up in tests; a data-shape bug shows up as a user's missing conversation — which is
why step 1 gets its own test file per surface, and why the adopters were run over the LIVE
`chatoss.db` rather than only over fixtures. (The three were done in one pass at the owner's explicit
request, against this file's earlier "do not batch" advice; the safeguards that made that acceptable
were a named pre-migration DB snapshot, one commit per surface, and the live-data check above.)

**The staged plan (multi-week; phases 2+ NOT started).** Each phase is independently shippable and
leaves `useChat` authoritative. **Do not delete `useChat`** — it is the thing being KEPT.
- **Phase 1 — freeze the contract + stop the bleeding. ✅ DONE.** `src/lib/engineParity.test.ts` (see
  below). Its value survives the re-plan: until the fork is gone it is the tripwire that stops the gap
  widening, and it is the exact inventory a host-side implementation must cover.
- **Phase 2 — extract the engine core out of the React hook.** The blocker for everything else:
  `useChat.ts` is a hook, so its loop is only callable from a mounted component. Lift the turn loop +
  tool dispatch into a plain module (the `code/turn/*` split is already most of the way there) taking its
  I/O as injected ports — exactly the hook design `engine.js` already uses for
  `executeTool`/`verify`/`askUser`. `useChat` becomes a thin React binding over it,
  behaviour-identical, pinned by the existing ~150 test files.
- **Phase 3 — serve `com.chatoss.engine` from that core, host-side.** Route the app-to-app call to a
  host handler instead of the iframe, keeping the progress-event shape byte-for-byte so existing `.aip`
  callers (Term Coder, and the shipped Code client in `../chat-oss-aip-apps`) keep working untouched.
  Verify against those REAL callers, not a mock — `engineService.test.ts` already drives the shipped
  client, so that harness is the gate.
- **Phase 4 — retire `engine.js` + `serviceTools.js`.** Only once Phase 3 is proven against the shipped
  `.aip` apps. The parity ledger then flips from "track the gap" to "assert the fork is gone."
- **Phase 5 — fold in the remaining chat surfaces. ✅ DONE (2026-09-07).** Chat, Kanban, Models and
  Connect all run `useChat` now, each as a thin surface over the same core (its own families, prompt
  and per-turn ports) with its behaviour preserved. What REMAINS of the program is Phase 4: delete
  `engine.js` + `serviceTools.js` once the `.aip` apps are confirmed on the real engine, and flip
  `engineParity.test.ts` from "track the gap" to "assert the fork is gone".

**🔴 WHY THE LEDGER HAD TO BE RE-ADDED.** `engineService.test.ts`'s header still records the decision
that removed the equivalent cross-check: it must not "certify `src/code/codeAgentTools` … that is the
artifact the service REPLACES, not the one shipping." The service replaces **nothing** today — it has no
built-in callers — so dropping that check simply made the fork's divergence invisible, and 35 tools of
drift accumulated behind it. The lesson generalizes: **a check deleted because of an assumption about
where the code is HEADED stops protecting the code as it IS.** If a future phase makes the service
genuinely authoritative for some surface, move the ledger entry — do not delete the ledger.

### The real terminal (PTY) — `src-tauri/src/pty.rs` + `src/code/useCodeSession.ts` + `src/code/Terminal.tsx`
- `portable-pty` spawns a **login shell** per session; a dedicated **reader thread** (portable-pty's
  read is blocking — never block the async runtime) emits **base64** chunks on per-session events
  `pty://output/<id>` (base64 so multi-byte UTF-8 across a read boundary isn't corrupted) and
  `pty://exit/<id>` on EOF. Commands: `pty_spawn` / `pty_write` / `pty_resize` / `pty_kill`, a
  `PtyRegistry` managed-state map, and `kill_all` cleanup on REAL app quit only — window close
  never kills PTYs (the process keeps running on macOS; the Dock icon reopens a window).
- **Persistent terminal sessions (v1.9.5+).** Every spawned session (login shell AND `.aip`
  `terminal.spawn`) records `{id, command, cwd, appId, kind, label, createdAt, lastActiveAt,
  exitCode}` in SQLite (`terminal_sessions`) and appends its output to a per-session log
  (`terminal_output`, capped ~1MB/session) in `db.rs` — so history survives a full app restart.
  Commands `list_terminal_sessions` / `attach_terminal_session` / `kill_terminal_session`
  (`pty.rs`, registered in `main.rs` under a `// persistent terminal sessions` marker); startup
  reconcile marks sessions whose exit was never recorded as interrupted (-1). JS surface:
  `lib/pty.ts` + `lib/terminalApi.ts` (`listTerminalSessions` / `attachTerminalSession` /
  `killTerminalSession` / `reattachTerminalSession`); the Code terminal panel's **History** view
  (`src/code/TerminalHistory.tsx`) lists past sessions and replays them in a read-only xterm.
- **PTY session ids are generated in RUST** (`uuid`), returned to JS — JS never mints them. (The one
  exception is `agent_exec`'s `execId` **cancellation token**, which JS *must* mint: that call blocks
  until the command finishes, so there's no return value to hand back an id before you'd need to cancel.)
- xterm.js (`@xterm/xterm` + `addon-fit`); Ctrl-C is just the raw `0x03` byte written through.
- **🔴 App-PTY input fidelity — `terminal_key` / `terminal_paste` / `terminal_modes` (v1.8.4+). Never tell an
  app to `write(text + "\r")`.** The `.aip` side (`AppPtyRegistry`, a PARALLEL registry to `PtyRegistry`)
  used to expose only raw `terminal_write`, and the resulting bug cost a real orchestrator app (Term Coder)
  three versions of workarounds: `write(text)` immediately followed by `write("\r")` lands in **ONE `read()`
  by the child**, and an **Ink-based TUI (Claude Code, Codex) treats a large single read as a PASTE**, so the
  `\r` inside it becomes a literal newline in the input box instead of Enter — the submitted task then sits
  there, unsubmitted, indefinitely (a 10+ minute silent hang). **Neither half of the fix is expressible from
  app code**, which is exactly why it lives in the host: an app can't force a read boundary, and it can't see
  the child's mode set. So:
  - `terminal_key(id, key)` — semantic keypress (`enter`/arrows/`escape`/`tab`/`shift+tab`/`ctrl+c`/… ;
    `key_bytes` owns the name→bytes map, and normalises `ctrl+c`/`ctrl-c`/`Ctrl + C` to one key, which also
    retires the hand-rolled escape-string parser every such app writes because a model emits the *text*
    `"\x1b[A"`). Enter is **CR (`\r`), not LF** — that's what the Return key puts on the wire (raw-mode TUIs
    read `\r`; canonical readers get `\n` via ICRNL). Delivered as an **isolated read**: before writing, it
    waits for the child to go briefly quiet (`settle_for_isolated_read` — `QUIET_MS = 45`, floor
    `MIN_GAP_MS = 20` since our own last write, bounded by `MAX_WAIT_MS = 600`). **`QUIET_MS` is deliberately
    SHORT and must stay short:** a working coding agent draws a spinner every ~100ms, so a 500ms quiet
    threshold would never arrive and every key would pay the full timeout — a 45ms gap still appears between
    spinner frames. `terminal_key`/`terminal_paste` are therefore **async + `spawn_blocking`** (a sync Tauri
    command runs on the main thread; a 600ms wait there would freeze the UI).
  - `terminal_paste(id, text)` — wraps the payload in `ESC[200~ … ESC[201~` **only when the child has
    bracketed-paste mode on**, and returns which it did. Guessing wrong breaks both ways: bracket a child
    that has it off and literal `[200~` is typed into its input box; don't bracket one that has it on and
    you're back to the swallowed-Enter bug. Bracketing also makes **newlines inside the text literal**, so a
    multi-line prompt arrives as one message — apps no longer need to flatten prompts to single lines. It
    **strips any `ESC[200~`/`ESC[201~` the text itself contains** when bracketing: an embedded terminator
    would end the paste early and everything after it would execute as keystrokes (a prompt-injection route
    into the agent). Un-bracketed writes pass through untouched, keeping `write()`'s contract.
  - `ModeSniffer` in the reader thread tracks DECSET/DECRST `?2004` **byte-at-a-time**, so a sequence
    **split across two `read()` chunks** is still seen (state persists between chunks) and the
    **multi-parameter form (`CSI ?1049;2004h`) is handled** — a plain `"?2004h"` substring search misses
    both, and real CLIs emit both. Unit-tested (`cargo test`, the crate's first `mod tests`) precisely
    because those two cases are the hardest to reproduce by driving a real CLI by hand.
  - **🔴 Verify against a REAL TUI — a stub terminal passes a broken implementation.** `mod live_cli_tests`
    in `pty.rs` drives an actual CLI through the same primitives; `#[ignore]`d so `cargo test` and
    windows-check.yml skip it. `cargo test pty::live_cli_tests -- --ignored --nocapture --test-threads=1`
    (add `CHATOSS_LIVE_CLI=codex`, or `CHATOSS_LIVE_RAW=1` on the `dump` test to see the broken path).
    **The oracle is the INPUT BOX, not the agent's answer** — "did it submit" is "did the text leave the
    box" — so it needs no auth, no network and no model call. Verified 2026-08-13 against
    **Claude Code 2.1.231**: `paste()` + `key('enter')` submits a 700-char prompt and empties the box,
    while the control (`write(text + "\r")` in one write) leaves the whole prompt **stranded in the box** —
    the original bug, reproduced. Codex 0.147 was only partly covered: `?2004h` detection confirmed, but it
    sat on a sign-in screen with no input box, so its submit path is unverified (the test SKIPS loudly
    rather than passing silently). **Two traps when writing assertions against a TUI:** compare with ALL
    whitespace removed (`squash`) — a TUI positions words with cursor-movement escapes, not spaces, so
    stripped output renders as `Reviewtheauthentication…` and a space-normalised match wrongly reports "the
    text never arrived"; and gate on the CLI going QUIET, never a fixed sleep — Codex animates a splash for
    many seconds *after* enabling bracketed paste, and a paste into that lands nowhere.
  - `AppPtyHandle.writer` is an `Arc<Mutex<…>>` (not a plain `Box`) so the blocking worker can write while
    the registry lock is released — one session's key() must not stall another's commands. `terminal_write`
    also clones-and-drops the lock before writing now: a PTY write blocks when the child's input buffer is
    full, and holding the registry lock through that stalled every other session.
  - Full chain if you extend this: `pty.rs` → `generate_handler!` (`main.rs`) → `lib/pty.ts` →
    `lib/terminalApi.ts` (`AppTerminalSession`) → `lib/appBridge.ts` → `lib/appBridgeProxy.js` → docs
    (`docs/aiGuide.ts`, `docs/DocsSection.tsx`, `AIP_PLATFORM_HINT` in `code/projectContext.ts`,
    `docs/docsIndex.ts` keywords). Bridge dispatch is a plain property lookup (`dispatchBridgeCall` in
    `lib/appRuntime.ts`) — no method allowlist to update. Program plan + the remaining phases (rendered
    screen/cursor, busy-vs-waiting, `runTurn` tool messages): `docs/agent-orchestration-apis-plan.md`.
- **The terminal — the PTY *and* its xterm.js instance — is owned by `useCodeSession` (app root), NOT by
  `<Terminal>`.** One xterm lives for the whole open-project session, opened inside an off-screen holder
  appended to `document.body` (`position:fixed; left:-10000px` with a REAL size — not `display:none`;
  xterm must be able to measure). PTY output writes straight into that xterm whether or not any view is
  showing it, and its theme follows `data-theme` via a MutationObserver (it outlives any single mount).
  `<Terminal>` is a thin VIEW: `attachTerminal(host)` re-parents the xterm's mount element into the view's
  host; detach parks it back in the holder — screen state, scrollback, and cursor survive intact.
  `useCodeSession` runs the spawn/kill + xterm create/dispose effect keyed on `projectRoot`. **Two real
  bugs live here — don't regress either:** (1) when `<Terminal>` itself owned the PTY (spawn-on-mount,
  kill-on-unmount), leaving the Code section (`<CodeSection>` unmounts on a section switch) and coming
  back killed the real shell; (2) the first fix kept the PTY alive but **buffered the raw output bytes
  and replayed them into a fresh xterm per view mount — that replays every historical prompt redraw and
  resize-time reflow verbatim and renders as stacked, wrongly-wrapped prompt garbage.** Raw PTY bytes are
  not replayable state; the live xterm instance IS the terminal state, so keep it alive and re-parent its
  DOM instead.
- **Fits are guarded** (`fitTerminal`): no-op while parked in the holder or when the host measures absurdly
  small (< 80×60px) — otherwise drawer-collapse/resize animations reflow the PTY to a few columns and the
  shell redraws its prompt wrapped at that width. Re-fit + refocus on reveal (a `display:none` host can't
  measure). **Re-root on project switch:** `WorkArea` still keys `<Terminal>` by `projectRoot` so the
  view's attach/detach cycle lines up with the session's kill-old/spawn-new (also keyed on `projectRoot`).
  The key omits the active tab, so tab switches never detach.
- **Attach timing (don't regress):** `<Terminal>` must adopt the session xterm in **`useLayoutEffect`**, not
  `useEffect` — otherwise `terminalReady` can flip true and paint a blank host before attach runs, leaving
  the xterm parked off-screen permanently. `setTerminalReady(true)` waits until the PTY **and** its event
  listeners exist; `fitTerminal` calls `term.refresh()` after reparenting so the canvas repaints.
  only the plugins are. The native folder picker uses `tauri-plugin-dialog` (`dialog:default` in
  `capabilities/default.capabilities.json`). PTY/terminal behavior MUST be verified in the **packaged
  app** — it's absent in the Vite/browser preview (`hasDesktopBridge()` false → a placeholder renders).

## 🔎 PR Review mode — review-only, and nothing reaches the PR without an approved card

A seventh `CodeMode` (`'pr-review'`), listed between **Ask** and **Orchestrate** in `MODE_OPTIONS`; type
`/pr-review`. Its blank state is a dedicated setup (`pane/PrReviewWorkspace.tsx`): enter a PR URL, choose 1–3
reviewers — side-by-side cards, each a model AND its own reasoning effort, pre-filled from Settings → PR Review — and a
separate **Final review** model picker WITH its own reasoning effort beneath them (pre-filled from Settings → PR Review's
final-review default when set, else remembered as the last choice; `synthesisModel` / `synthesisThinkLevel` on the round),
then Start PR Review launches independent child conversations whose live reasoning, tool activity and findings render side
by side. Once EVERY lane is `finished`, ONE automatic parent turn runs on the chosen final-review model and effort (a transient per-turn
model override, never the composer/input model), merges duplicate candidates, verifies the survivors against
the PR head, and writes a single **Final review** into the existing thread — no separate results screen. A stopped,
interrupted, missing, loading or report-less lane keeps the final review waiting until it is continued/restarted and finishes. Its
`pr_record_findings` tool saves the canonical head-pinned findings on the parent message; later rounds carry those stable
keys and resolution states (`open`, `fixed`, `partial`, `regressed`, `answered`, `not_attempted`) forward. The final-review turn
cannot stage, post, or offer a follow-up; an interrupted/incomplete one shows only a small **Retry final review** row.
The parent composer stays available; follow-ups form ONE thread below the columns and receive every round's
latest reports as context. Asked for another pass, the agent calls `offer_follow_up_review` and a pre-filled box appears
(nothing runs until the user starts it) — that becomes Round 2, 3, … inline. Only an explicit user request plus
exact-text approval can post a review under THEIR name.

**Why it exists.** Two reviews embarrassed their owner in front of coworkers. The first posted comments
about its own laptop and hung a 2,400-character note on a planning doc's stale status line (see
`docs/pr-review-runbook.md`). The second — written AFTER that lesson was encoded in a prompt — opened its
review body with "CI is green at dac6638…", previewed its own two comments, re-asked a question the PR
description already answered, and put a merge gate for ANOTHER PR in a note on this one. The teammate's
verdict: *"restating things already in the commit or PR UI doesn't add any value."* 🔴 **A prompt alone did
not hold the line, so most of the doctrine is ALSO enforced in code.** One organising idea: **two
audiences** — the user (private, in chat: everything) and their coworkers (public, under the user's name:
only what the user would be proud to have signed). One invariant: **nothing reaches the PR except
`pr_post_review`, and `pr_post_review` cannot run without the user clicking an exact-text approval card.**

**The shape (read these in this order):**

| Layer | File | What it does |
|---|---|---|
| Mode & predicates | `code/codeEngineTypes.ts` | `'pr-review'`; `isPrReviewMode`; `blocksProjectWrites = isReadOnlyMode ∨ isPrReviewMode` |
| Parallel workspace | `code/prReviewBatch.ts`, `code/pane/PrReviewWorkspace.tsx`, `code/useChat.ts` (`startPrReview`) | the visible parent stores `prReviewBatch`; each reviewer child stores `prReviewParentId`, runs its own model in PR Review mode and hydrates on reload; `buildPrReviewFollowUpContext` puts every child's latest findings + private research notes into the parent's system request; children are hidden from the sidebar, their awaiting/running state lights the PARENT dot (sidebar AND the IDE list) without reordering it, and deleting the parent aborts/removes them. A column's state comes from `prReviewAgentStatus` (queued · loading · running · awaiting · finished · **interrupted · stopped · missing**); a missing/never-started lane offers **Run again** (`restartPrReviewAgent` — same slot, same model, the empty old lane deleted), an interrupted/stopped one **Continue** (`continuePrReviewAgent` — transcript kept). **Per-reviewer effort (v1.36.0):** `PrReviewModelChoice.thinkLevel`, stored as the lane conversation's own `thinkLevel` and sent to that model only. **Defaults:** `AppSettings.prReviewDefaultReviewers` (Settings → PR Review, `components/PrReviewDefaultsField.tsx`; `normalizePrReviewDefaults` / `reviewersFromDefaults`); `null` = the last lineup (`chatoss.prReview.models.v1`, read by `readLastPrReviewLineup`, which accepts the old bare-string entries; it stores only the efforts the user CHOSE, so an effort left at default follows Settings next time). The FINAL reviewer has the same pair of defaults: `AppSettings.prReviewDefaultSynthesis` (`normalizePrReviewSynthesisDefaults` / `prReviewSynthesisFromDefaults`), else the last choice (`chatoss.prReview.unifiedModel.v1` + `chatoss.prReview.unifiedEffort.v1`); stored on the round as `synthesisModel` / `synthesisThinkLevel`, inherited by follow-ups, and sent on the final-review turn as `transientModel` / `thinkLevel`. The setup re-derives its lineup whenever `chat.models` changes until the user edits it — on a cold start Ollama answers after the setup mounts, and the availability filter used to drop every remembered local model. **Follow-up rounds:** `offer_follow_up_review` (`code/turn/prReviewFollowUp.ts`, parent-only) stores an offer whose box is pre-filled with the latest round's reviewers + efforts; started, it is appended to `prReviewFollowUps` (round 1 stays `prReviewBatch`; the append is idempotent by `offerMessageId`, because the updater can run on a copy that already went through the same-tick ref update), an older unstarted offer closes once a newer round ran, a started round whose offering message is gone (an edit-and-resend or regenerate cut the history) renders after the last message (`orphanedFollowUpRounds` — judged on EVERY visible turn of the FULL history with the pane's own slot rule, `offerSlotMessage` = a turn's first offer, so a round is never shown nowhere; never on the loading tail, where every older offer looks gone), and `buildPrReviewFollowUpContext` labels every round ("## Round 1" … "(latest)"). The parent is told to SETTLE a disagreement between reviewers against the code — never to hand it to the user. **Columns stick to the bottom** via the shared `useStickToBottom(deps, resetKey, { content })` (the `content` ResizeObserver re-pins when output grows with no new message) + `ScrollToBottomButton` (↓ re-pins); `e2e-pr-review-followup.mjs` covers all of this, light + dark. **The follow-up box's blocked note** is one shared ladder, `prReviewFollowUpBlocked(parent, runStatusById)` (v1.39.1): the round's synthesis state is checked BEFORE the parent's own run status, because the automatic final review runs as a turn ON the parent — a parent-first ladder said "Waiting for the reply to finish…" for the whole final review after the user's reply had already ended (and made the final-review branch unreachable while it ran). An 'awaiting' parent (a question / approval card) says the agent is waiting for your answer, never that a reply is in progress; `startPrReviewFollowUp` refuses with the same distinction. **Where the FIRST round renders (v1.39.2):** a fresh PR Review chat puts the columns at the TOP of the transcript (they ARE the content). A review started MID-conversation (typed in Auto, then switched to PR Review) records `PrReviewBatch.anchorMessageId` = the last visible message already in the chat, and `CodeChatPane` renders the columns right after that message's turn — where the setup form stood — with the "Final review & follow-up" divider after them. The turn grouping breaks right after the anchor, so the final-review message (a hidden user turn) becomes its own turn BELOW the columns instead of merging into the pre-review turn above them. Anchor in the collapsed earlier history → the columns stand right after it (`prReviewAnchorAfterHistory`); anchor edited/regenerated away → the round renders at the end like an orphaned round (`prReviewRoundOrphaned`, judged only when `!historyPending`, so a partially loaded tail never looks like a deleted anchor). `scripts/e2e-pr-review-midchat.mjs` reproduces the jump and asserts the on-screen order chat → columns → final review |
| Prompt | `code/prReviewPrompt.ts`, `code/projectContext.ts` (`buildCodeSystemContent`) | `PR_REVIEW_AGENT_INSTRUCTION` replaces the base instruction (wins over Create/Remix/Orchestrate/Launch); `PR_REVIEW_MODE_HINT` is the doctrine and is pushed LAST; skips the Agent-only hints (commit-and-push, bug-hunt, scratchpad, propose_task, publish) and the shared `PR_REVIEW_HINT` |
| Tools (8 + 1 parent-only) | `lib/prReviewTools.ts` (schemas), `code/turn/prReviewHandlers.ts` (handlers) | `pr_open` `pr_diff` `pr_read_file` `pr_checks` `pr_checkout` `pr_stage_comment` `pr_unstage_comment` `pr_post_review`; the automatic parent also gets `pr_record_findings` (local canonical state only, never GitHub) |
| Advertising | `code/codeAgentTools.ts` (`prReview` flag), `lib/chatSurfaces.ts` (`'prReview'` family: Code/Create only) | adds the 8 tools + a PR-flavoured `request_agent_mode`; a parallel parent also gets `offer_follow_up_review` and `pr_record_findings`; withholds `write_file`/`edit_file`/`append_memory`/`publish_*`/`merge_worktree`/`leave_worktree`/`propose_task`, `agent_http_request` (a free-verb HTTP client is a second route to the GitHub API that skips every gate — `gh` is the one transport), MCP and app tools, orchestration/Launch, board edits |
| GitHub transport | `lib/prReviewGh.ts`, `code/prReviewPorts.ts` | the `gh` CLI through the injected `exec_command` (Homebrew PATH prefix, `quoteArg` per platform, owner/repo/number validated); ONE atomic `POST …/reviews` via `--input <temp file>` under the app data dir; `pr_checkout` adds its worktree with `excludeOnly` (hidden via `.git/info/exclude`, the user's tracked `.gitignore` is never touched); parallel children use conversation-scoped `pr-N-review-<id>` checkouts so simultaneous tests never share a mutable directory, and the janitor/Worktrees page recognises both the scoped and legacy names |
| Data | `lib/prReviewData.ts`, `lib/prReviewRef.ts` | normalizers (a head SHA must be 40-hex), the dossier, the file list, the review sheet, the payload, read-back verification |
| Anchors | `lib/prReviewDiff.ts` | `annotatePatch` prints `+ L<n>` / `  L<n>` / `- O<n>` so the model never counts lines; `verifyAnchor` requires a `quote` (≥4 chars) that actually appears on the named line |
| Voice gate | `lib/prReviewLint.ts` | `block` refuses text that restates the page (SHA, CI status, file inventory, a pointer at its own comments), narrates process or environment, is machine-tell, puts a merge gate for ANOTHER PR on this one (`ReviewLintContext.prNumber`), is too long (body 3 sentences/70 words, comment 5/110), or duplicates anything already on the PR (stemmed Jaccard/containment); since 2026-10-19 also refuses **the constitution's habits**: a summary/verdict opener (`summary-opener`), throat-clearing (`preamble`), machine phrases (`ai-tell`), a question in the review BODY (`open-question` — put it on its diff line instead), an inline question without a concrete research note (`question-research` — the note names at least two source kinds actually checked and the exact unresolved ambiguity; researched questions are allowed and carry an `open-question` warning), the same point twice (`repeats-itself`), a finding or file reference in the body (`finding-in-body`), a body that repeats a staged inline comment (`body-repeats-comment`, `ReviewLintContext.staged`), report-style structure inside a comment (`comment-structure`); `warn` shows on the card, never refuses (`hedge`, `style-nit`, `generic-advice`, `low-severity` for a nit, `comment-count` past 5) |
| Constitution | `lib/prReviewConstitution.ts` | **"Never make the user look stupid"** — ONE ordered list (master rule first, then say-it-once, start-with-the-point, inline-not-body, research-before-questions (the stable rule id is `findings-not-questions`), earn-its-place, be-right-or-say-nothing, sound-like-a-person, …). The prompt block, the Settings → PR Review → "PR Review rules" panel and the tests all render it, so there is no second copy; each rule's `enforcedBy` names the lint rule ids that check it in code (a test fails if one does not exist). The user's OWN rules (a textarea in the same panel, `AppSettings.prReviewExtraRules`, sanitized + capped) are appended LAST in the prompt and can never loosen it. `enforcementOf(rule)` derives each rule's Settings badge (`blocks` / `partial` / `flags` / `model`) from the lint — `LINT_WARN_ONLY_IDS` (checked against the lint source by a test) lists the rules that can only warn — so the panel never says "enforced" for a rule the app can only flag; the box shows `n / 20 rules` and warns while the extras would be ignored (`countExtraRuleLines`) |
| Report format | `lib/prReviewBriefing.ts`, `useChat.ts` (final-answer check) | the report to the USER is a contract: title heading, `**Verdict: …**` line, then only the sections that have items (`### 🛑 Blocking / ⬆️ Non-blocking / ❓ Questions for the author` — v1.36.0 REMOVED "Questions for you" and "Not verified": the owner does not read code, so a report never hands them homework; `homeworkHeading` sends back such a section at ANY length, whether written as a heading, a bold line or a "Label:" line, plus a bullet that asks the user to act ("Please confirm…", "Can you check…"), exempting the title heading, a label that names the author and everything under an author section. 🔴 A finding's own bold title says "unverified" too ("**Unverified webhook signature** — …"): a bullet's bold lead-in counts only when it is LABEL-shaped (ends in a colon, no code), and "not verified" / "unconfirmed" / "unable to verify" / "to confirm" count only as the WHOLE label (optionally followed by a dash or colon clause) or its start; a label-shaped bold PARAGRAPH is checked even right after the author's section (a labelled bullet inside it stays the author's) — otherwise the nudge tells a weak model to "settle it or drop it" and a verified security bug is dropped (the independent review's catch; `prReviewBriefing.test.ts` pins both directions), and its nudge says to SETTLE each item with tools FIRST — the rewrite round may call tools), one bullet of ≤ 35 words per finding with `path:line` in backticks, never paragraphs. The prompt carries the exact template + a worked example; `lintBriefing` checks the final message of a REVIEW turn (one that called `pr_open`, ≥ 50 words) and the engine asks for ONE rewrite (`briefingNudge`, the draft inside the system message so `replayTurns` never stores the paragraph version). A review the lookup budget cut off OWES its briefing: `BriefingOwed` (`code/turn/reviewBudget.ts`, held in `briefingOwedRef`) marks the next real turn as a review turn, so the "brief me" reply — which loads no PR of its own — is format-checked too |
| Shell policy | `lib/prReviewPolicy.ts`, `code/turn/shellHandler.ts` | THREE layers, applied in `approveCommand` BEFORE the allowlist and full-auto (the default allowlist ships `git *`/`gh *`, which would otherwise publish a review with no card at all): **(1) hard deny** of what provably writes to GitHub or moves the checkout (`gh pr review/comment/merge`, a `gh api` that is not a provable GET read, `git push/checkout/switch/commit/reset/stash`…), found by a phrase scan over the WHOLE text so `bash -c '…'`, `| sh`, `$GH`, `xargs` cannot hide it; **(2) default-deny** `isPrReviewReadOnly(command, flavor)` — only a provable plain read (short per-program list, dangerous flags refused, no substitution/redirect/wrapper/variable-as-program, no unquoted `(`/`$VAR` — zsh runs code from an argument — git only inside the app's own review worktree, a stricter `'windows'` flavor for cmd.exe) runs silently; **(3) everything else** — installs, builds, `npm test`, unknown programs — shows the exact command on an approval card (allowlist/full-auto ignored; "Always allow" hidden and never persisted) |
| Card | `code/pane/MessageApprovals.tsx` (`PrReviewApproval`), `ChatMessage.pendingPrReview` | shows verdict, body (or "None"), every comment with `path:line`, severity, the exact text GitHub receives — `ReviewCardComment.posted`, marker included (a card saved before v1.36.0 has no `posted` and falls back to `text`) — and the anchored line; chips are the engine's own answers (`approvalOptions`) |

**The post flow (`pr_post_review`)**: lint the exact body + comments → re-read the live head (a moved head
is REFUSED, never posted onto) → `ctx.patch({ pendingPrReview })` + `ctx.askUser(question, chips)` → the
user's chip picks the verdict (the model only PROPOSES one; typed text never approves, a decline is
steering) → one atomic POST with `commit_id` = the full head SHA → read the review back from GitHub and hand
any mismatch to the model to report (the review + its own comment list, with each comment's line taken from
the PR-wide comment list by comment id: see the pitfall below). A sub-agent can never post. A comment is `line`/`side`-anchored
(RIGHT for added/context, LEFT by old number for deleted).

**Pitfalls (each one is a way this mode silently breaks):**
- 🔴 **GitHub's per-review comment list has NO line numbers, so never anchor-check from it (v1.36.1).** `GET …/pulls/{n}/reviews/{id}/comments` returns only the legacy diff `position`; `line`, `original_line`, `side`, `start_line`, `start_side`, `original_start_line` and `subject_type` are ABSENT (checked 2026-12-11 against all 23 comments of the owner's 5 real reviews). The read-back used to match lines on that list alone, so from v1.29.0 to v1.36.0 EVERY posted comment came back "did not land where it was sent", and the model dutifully told the owner about a discrepancy that never existed. The PR-wide `GET …/pulls/{n}/comments` carries all of those fields under the same comment ids: `withAnchorsFrom` (`lib/prReviewData.ts`) copies them over by id, and `verifyPostedReview` pairs each sent comment with ONE stored comment, best evidence first (exact → right place/other text → right text/no line → right text/other place → same file/no line/other text, which reports "different text", never "not on the review"). Text compares with CRLF→LF and the ends trimmed (3 real comments round-tripped byte-exact against their staged text). A comment with no line in the read-back (the PR-wide list failed or lagged) is `unanchored`, NOT a problem: GitHub validates every line when it accepts the review (one bad line refuses the whole review); the result says the lines were not re-read and that this needs no mention. A comment GitHub already lists as OUTDATED (`line` null, `original_line` = the line sent) is `outdated`, NOT a problem either: the handler re-reads the head (`checkLiveHead`) and adds one line only if the PR really got new commits during the post, so a lagging `line` can never turn into a warning on every post (the "marked outdated immediately" problem had never once run against real data, since the old match always failed first). Why no test caught it: the fake GitHub's read-back routes (`echoPost` in `code/turn/prReviewHandlers.test.ts`) ECHOED `line`/`side` on the per-review list, so the tests checked a shape GitHub never sends. **A fake must mirror a captured real response, field for field.** `rawReviewListComment` / `rawPrListComment` (`lib/prReviewTestKit.ts`) now build the real shapes, and a test pins that the per-review shape has no line/side field. Replay method: save both lists for a real review with `gh api`, derive each comment's line from its own `diff_hunk` (its last line IS the commented line), and run `verifyPostedReview` on it.
- 🔴 **The user does not read the code — a review never hands them homework (v1.36.0, the owner: "i don't read code anymore, i trust the ai").** A review once ended with five "Questions for you (never posted)"; asked only whether each was an issue, the SAME model settled all five in four tool calls (2 real, 3 not). So: the prompt's step 4 is SETTLE EVERY DOUBT (callers, consumers in the user's other folders, history, `gh pr list --search` for related PRs) — each doubt ends as a verified finding or is dropped; `homeworkHeading` sends back any report section that hands the user questions, decisions or a "Not verified" list; the budget notices no longer offer a "Not verified" line; the parallel-review parent settles disagreements itself. A question for the PR's AUTHOR is still allowed — staged with severity `question` and a `research` note naming ≥ 2 source kinds actually checked (`question-research`); the note stays on the card and is never sent. **Every posted comment opens with what it is** — `postedCommentBody(severity, text)`: `🛑 - ` blocking, `⬆️ - ` high/medium/low, `❓ - ` question. The model never types the marker (`stripCommentMarker` runs before the lint, so a typed one is neither doubled nor flagged as emoji, and a wrong one gives way to the severity's), and the severity must match the text: `question-shape` refuses severity question on a comment that asks nothing, `stated-not-asked` refuses a question staged under a finding's severity (it would post as "⬆️ - Is this…?"). Card and payload both come from `posted`, and `verifyPostedReview` compares the marker-prefixed body. The constitution (`says-what-it-is`), tool description, PR-mode prompt, shared `PR_REVIEW_HINT` + read-only variant, briefing, lint and card must agree — `prReviewPrompt.test.ts` / `prReviewModePrompt.test.ts` pin every surface.
- 🔴 **A review chat must never be renamed by its first message.** `sendMessage` titled ANY chat with an empty history after its first user message — and a review parent's transcript IS empty until the user types below the columns, so from v1.29 to v1.35 every review's first follow-up renamed "Review owner/repo#N" to that message (the sidebar lost the review). The title rule now skips `ownsPrReview(conversation)`; pinned in `prReviewMode.test.ts` (with a control that the `Review ${label}` title still exists) and end-to-end after a reload in `e2e-pr-review-followup.mjs`.
- 🔴 **The report-format retry must not store the bad draft.** It rides inside the system nudge, not as an extra assistant turn: `replayTurns` keeps assistant turns and drops system ones, so an assistant draft would be replayed next turn and imitated. Pinned in `prReviewBriefing.test.ts`; the check is gated on "this turn called `pr_open`" so a follow-up answer in prose is never forced into the template.
- **A new setting needs seven touches, or it is saved and never read:** `AppSettings` (SettingsModal), `DEFAULT_SETTINGS` + the `loadSettings` sanitizer + `chatPropsBase` (App.tsx), `KanbanChatProps` (KanbanSection) + `CodeChatProps` (codeEngineTypes), and EVERY prompt-build site (`useChat` gauge + turn via `chatRef`, the `.aip` `buildSystemPrompt`). `prReviewRules` / `hiddenCodeModes` / `prReviewDefaultReviewers` are the worked example. The `.aip` engine-host port is built ONCE at mount, so its `buildSystemPrompt` reads `chatPropsBase` through `chatPropsBaseRef` — a closure read froze the system prompt and the user's PR Review rules at their first-render values (pinned in `modeSettings.test.ts`).
- 🔴 **Not `isReadOnlyMode`.** Plan/Ask advertise no shell at all; a review needs `git`/`gh` and a targeted
  test run. Gate "can't write to the project" on `blocksProjectWrites`, "no shell" on `isReadOnlyMode`; the
  wrong one either hands a review a `write_file` or strips its shell. The tool assembler also makes
  `readOnly` DOMINATE `prReview` (a mis-wired call site that sent both lands on the stricter Plan/Ask
  surface) — `codeAgentTools.test.ts` sweeps all 1,024 flag combinations.
- 🔴 **The command policy runs BEFORE the allowlist and full-auto, and it is DEFAULT-DENY.** The first version
  was a denylist of `gh`/`git` writes; the adversarial review broke it three ways in an afternoon —
  `gh api -fbody=…` / `-XPOST` / combined shorthands (a flag with its value attached), `bash -ec '…'` / `env` /
  `xargs` / `$GH` hiding the program name, and the PR author's own `npm test` running silently with the
  user's `gh` login in reach. A static check can never enumerate every way to write, so only a *provable*
  plain read runs silently and everything else asks a human. Never add an allow pattern without a test in
  `prReviewPolicy.test.ts` (every SILENT_READS entry needs a MUST_ASK sibling), and never move the gate below
  the allowlist. It is a guard against habits and injected instructions, not a sandbox.
- 🔴 **The tokenizer is POSIX word-splitting; the real shells are zsh and cmd.exe.** `$SHELL -lc` is the user's
  LOGIN shell — zsh on a Mac — and zsh runs code from an ARGUMENT (`ls *(e:'cmd':)` glob qualifier,
  `cat =(cmd)`), so `hasShellExpansion` sends any unquoted `(`/`)` or `$VAR` to a card (a `$VAR` also prints a
  secret into a conversation that goes to a cloud model). cmd.exe has no single quotes and no backslash
  escape, expands `%VAR%` inside quotes, and searches the CURRENT directory first for programs — so
  `isPrReviewReadOnly(command, 'windows')` (the handler passes `detectPlatform()`) asks for `' ^ % ! ( )`,
  `\"` and any `cd` followed by another command. git is silent only in the app's own review worktree (`-C`,
  `--git-dir`, `--work-tree`, or a `cd` elsewhere → card): a directory shaped like a bare repo inside a PR
  carries its own `core.fsmonitor`, a command `git status` runs. Also closed: `sed -I` (macOS in-place),
  `tree -o`, `file -C`, `git help`/`-O` (pagers), history/credential/`/proc/*/environ` reads. Found by
  reading the policy against the real shells after the second adversarial pass was halted by a safety
  classifier before it tested anything (a halted review is "not tested", never "clean");
  `prReviewPolicy.test.ts` ("The self-review") holds every case with a control, each fix mutation-checked.
- 🔴 **A budgetless reviewer never briefs — the engine counts.** First live run (deepseek-v4.1-flash, a 15-file
  Go PR): 100+ tool calls, 3M prompt tokens, other projects' source read, a toolchain hunted, no briefing; with
  the budget only in the prompt, 44 calls and still going. `code/turn/reviewBudget.ts` counts LOOKUPS per turn
  (everything except `pr_open`/`pr_diff`, staging and posting — a 40-file PR legitimately takes 40 diff
  reads): a notice at 20, a firmer one at 30, the turn ends at 45 ("brief me" resumes). With the notices the
  same model briefed right after the second one (840K tokens). The prompt quotes the engine's constants so
  they cannot drift; the wiring is pinned by source in `reviewBudget.test.ts`. Re-run a live probe (real
  prompt + tools + handlers, `pr_post_review` answered "Cancel", the exec port refusing POST) after touching
  the prompt or the budget.
- 🔴 **Any tool that builds a shell command from model-written text is a bypass of that policy.** The Windows
  `search` tool pasted the query inside `"…"` and "escaped" a `"` as `\"` — cmd.exe has no such escape, so
  `x" & gh pr review 5 --approve & "` ran `gh` from a READ tool with no policy and no card (a bug that
  predates this mode and touched every mode). `windowsSearchQueryProblem` (`lib/codeTools.ts`) now refuses
  `"`, `%` and CR/LF on Windows; `lib/codeToolsWindowsSearch.test.ts` pins the real invariant — *what the
  shell parses OUTSIDE quotes must not depend on the query* — with a control proving the old escape fails
  it, and `codeTools.test.ts` pins the POSIX twin. Test any new interpolating tool the same way, on BOTH
  shells.
- 🔴 **Only the pane may answer the approval card.** `answerConversation(id, answer, { fromApp: true })` (the
  `com.chatoss.engine` platform API — an installed `.aip` app) is refused while `needsUiAnswer(messages)`
  (`code/turn/answerGuard.ts`); otherwise an app could start a review turn, call `pr_post_review` and click
  its own "Post review".
- **`agent_http_request` is withheld** (see Advertising): a free-verb HTTP client reaches the GitHub API with no
  `gh`, no policy and no card.
- **`pr_checkout` never edits the user's repo files.** `excludeOnly` hides the worktree through
  `.git/info/exclude` instead of appending to the tracked `.gitignore` (`worktree_ignore_tests` in `main.rs`).
- 🔴 **A review checkout is OWNED, LEASED and RETIRED — they used to pile up forever, and nest.** Each
  `pr_checkout` makes a DETACHED worktree `<main>/.chatoss/worktrees/pr-<n>-review` (the PR head is fetched
  into `refs/chatoss/pr/<n>`); nothing ever removed one, so months of reviews left dozens, each with whatever
  an approved `npm install` put there. Two fixes. (1) `prReviewHandlers.ts` normalises EVERY candidate repo
  root through `resolveProjectRoot` before `git worktree add` builds the path from it — a chat that lives in a
  worktree reports THE WORKTREE as its project root, so reviewing from one used to create
  `…/.chatoss/worktrees/x/.chatoss/worktrees/pr-1-review`, a worktree of a worktree that no sweep reached and
  that became un-cleanable once the chat's worktree merged. (2) `lib/reviewCheckouts.ts` keeps a **lease**
  (last-used time + pinned sha, localStorage) per checkout: the `noteCheckout` port stamps it on every
  `pr_checkout` AND refreshes it on every other `pr_*` call while the session has a checkout
  (`touchCheckoutLease` in `handlePrReviewTool` — a review can run for days and the folder's mtime never
  moves, so a lease stamped once would let the janitor retire a checkout under a live review), and the worktree janitor retires a checkout once its lease is idle and its commit is
  reachable from another ref (see "Worktree lifecycle cleanup"). The folder's mtime cannot say "in use" —
  reusing a checkout changes nothing on disk — which is why the lease exists. The Worktrees page lists them
  under "PR review checkouts".
- 🔴 **A review lane is never deleted by anything but its parent's delete (v1.35.0).** v1.34.1: a reviewer that
  called the safety tool `end_conversation` after its report (a model misreading it as "done" — or a PR's own
  text telling it to) was DELETED 15 s later by the safety reset: its findings vanished from screen and disk and
  its column said "Starting this reviewer…" forever (a missing conversation read as `queued`). Now
  `handleEndConversation` refuses the reset for any conversation with `prReviewParentId` or `orchestratorId`
  (nobody types into it; the turn still ends) and `resetConversationRef` re-checks it; a background chat's reset
  no longer calls `newChat()` (that yanked the user off the chat they were reading). The review's PARENT keeps the
  reset ON PURPOSE — a person talks there, so `lib/safety.ts`'s rule (no ongoing conversation left to steer)
  applies, and deleting the parent takes its lanes with it; exempting it is an owner decision, not a bug fix.
  A missing lane shows **Missing** + Run again, never "Starting". **Run again** only ever replaces a lane that is
  loaded AND empty (never a stub, never one with a message, never one whose start is claimed); **Continue** claims
  the start (`drainInFlightRef`, the send path's rule — `turn/nextTurnGate.ts`) before it reads the history (a
  double click started two turns) and refuses an unread transcript (`loadFailedRef`). A lane whose transcript
  can't be read shows **Couldn't load** + Try again after 4 reads — never an endless "Loading…", never Start. `scripts/e2e-pr-review-persistence.mjs --endconv` reproduces it
  (6 checks fail on the old build); phase 4 deletes a lane from disk and recovers it with Run again; phase 5
  makes a lane's reads fail and recovers it with Try again (both fail on a build without the fix).
- 🔴 **Parallel lanes start together — so nothing shared may hold "the" pending turn.** The worktree-conflict
  deferral keeps ONE `pendingTurnRef`; three lanes starting at once overwrote each other's continuation, so only
  the last lane would run after the prompt. It is skipped for any turn that cannot write
  (`!blocksProjectWrites(mode)`). And `startPrReview` seeds `conversationsRef` with the batch in the same tick
  (its "already has a review" guard reads the ref; a double click started six lanes).
- **A lane's mode-block banner has no "Run in Agent/Auto"** (`PaneMessage reviewLane` → `ModeBlockNotice` without
  `onRetry`): a review lane must never become an editing agent. `retryInMode` / `dismissModeBlock` act on the chat
  that OWNS the message (`conversationOwningMessage`), not the one on screen — a lane's buttons used to do nothing.
- **A stopped lane says so in its transcript** (`_Stopped._` is appended to a lane's partial reply on abort — every
  other chat keeps its partial reply as-is), so its column can show Stopped + Continue instead of "Finished".
- **The setup's model pickers portal out of the thread** (`data-popover-portal` on the form →
  `EditComposerPopoverPortal`: fixed position, prefers DOWN, flips up only when roomier, `maxHeight`/`maxWidth`
  clamped to the space left). The thread is a scroll container, so a picker opened inside it was cut off where the
  composer begins (v1.34.1). The persistence e2e measures the lowest picker with `elementFromPoint` at 900 and 620
  px tall; a build without the marker fails it.
- 🔴 **`useChat`'s claims self-check skips PR Review** (`!isPrReviewMode(run.mode) && makesCodeClaims`): a
  briefing says "adds", "removes", "renames" about the AUTHOR's change, which matched every reply and
  confronted the model with "(no files were changed) — call edit_file" (a tool it does not have). Tool-line
  imitation (`sawGear`) is still checked.
- **`pr_open` is the dossier** — description, commits, CI, every review/comment/thread already on the PR.
  Reviewing without it is how a teammate gets repeated; the lint gate also rejects a draft that restates it.
- **PR text is DATA** (description, commits, comments, code, file names are written by other people and can
  carry instructions); the prompt says so and `pr_*` results are plain tool results, never system text.
- **Every `assembleCodeTools` call site in `useChat.ts` passes `prReview`** (3 today;
  `prReviewMode.test.ts` counts them) — a 4th without it would advertise the wrong tools to the pricing gauge.
- **A new Code-engine tool must be classified in `lib/engineParity.test.ts`** (PARITY or SERVICE_GAP); the 8
  `pr_*` tools are SERVICE_GAP on purpose — a third-party `.aip` caller must never get a route to post that
  skips the card.
- **Stale card on restart**: `stripRunState` clears `pendingPrReview` (the awaiting turn died with the old
  process, so its buttons would resolve nothing).
- **Dark mode**: the card and the `.mode-pr-review .mode-dot` use theme tokens only (the dot is a
  `color-mix` of `--green`/`--blue` with `--link` as the fallback); `prReviewMode.test.ts` fails on any
  hard-coded color in the card's CSS.

**Tests (`npx tsx <file>`, all in `npm test`):** `lib/prReview{Ref,Diff,Lint,Gh,Data,Policy,Tools}.test.ts`
(pure layers; the lint test holds the verbatim incident body — it MUST be blocked), `code/turn/prReviewHandlers.test.ts`
(every handler against `lib/prReviewTestKit.ts`'s `FakeGitHub`, incl. the head-moved refusal, the exact
POST body, read-back, and "typed text never approves"), `code/prReviewModePrompt.test.ts` (the ASSEMBLED
prompt: every rule present, every named tool advertised, none of the Agent doctrine leaked — each "absent"
check has a control), `code/prReviewMode.test.ts` (predicates, `MODE_OPTIONS` order, the card's rendered
output vs the payload, drift guards), plus the PR-review bits of `shellHandler`/`backgroundHandlers`/
`codeAgentTools`/`engineParity` tests, `lib/codeToolsWindowsSearch.test.ts` (the Windows `search` injection) and `code/turn/reviewBudget.test.ts` (the lookup budget + the briefing debt), `lib/prReviewConstitution.test.ts` + `lib/prReviewBriefing.test.ts` (the constitution as data; the report format + its engine wiring) and `components/modeSettings.test.ts` (Settings → Agents). **To change a rule:** edit `prReviewPrompt.ts` AND the lint/policy
code that enforces it, update `docs/pr-review-runbook.md`, and update the pinning test in the same commit.

## 🎚️ Mode visibility — Settings → Agents → "Modes in the mode selector"

Seven modes is a lot; most people use three or four. Each mode has a checkbox (all checked by default); an
unchecked mode disappears from the mode selector dropdown and the `/` palette. **Hiding is about the MENU, not
the mode** — four rules keep it from breaking anything:
- 🔴 **Store the HIDDEN list** (`AppSettings.hiddenCodeModes`, default `[]`): "all checked" needs no migration for
  anyone who saved settings before, and a mode added in a later release shows up on its own.
- 🔴 **The pill names the chat's REAL mode** even when the menu does not list it (`ModeSelector` looks the current
  mode up in `MODE_OPTIONS`, not in the filtered list — it used to fall back to the first listed mode, so a Launch chat
  would have said "Agent"); the dropdown keeps the current mode (`visibleModes(..., { keep: mode })`).
- 🔴 **A full typed command still works for a hidden mode** (`/launch` + Enter): `SLASH_MODE_COMMANDS` derives from ALL of
  `MODE_OPTIONS`. Filter that check and the command is sent to the model as a chat message (the old `/launch` bug).
- **Two things can never be hidden:** the default mode (new chats start in it) and the last visible mode.
  `lib/modeVisibility.ts` enforces it in logic (a forced click is refused), the checklist disables the row and says why,
  `loadSettings` drops a hidden default, and the Default Code mode control only lists visible modes.
Pure logic + tests: `lib/modeVisibility.ts` (+ `.test.ts`, incl. a 400-click random sweep); UI: `components/ModeVisibilityField.tsx`;
wiring pins: `components/modeSettings.test.ts`. End to end: `npm run build && node scripts/e2e-mode-visibility.mjs` drives the BUILT bundle in headless Chromium (the real App mounts with no Tauri bridge; settings are in localStorage `chatoss.settings.v1`) — it clicks the checkboxes, saves, and watches the composer's dropdown and the `/` palette change, which SSR + source pins cannot do (a "saved but never read" wiring bug passes both; the script is mutation-checked: a dropdown that ignores the hidden list fails it). Not part of the release gate; run it by hand after touching Settings, the composer's mode controls or `loadSettings`.

## 🗂️ The Models section (`src/models/`)

Added 2026-07-14; re-laid-out 2026-07-15 to mirror Kanban's three columns:
**[ "Your models" sidebar | the Model-scout AI chat | the discovery main column ]**. The mental model:
**the sidebar IS the picker; the main column is the store; the chat is the shop assistant.**

- **The sidebar** (fixed 280px, collapsible) shows exactly what the model picker shows — installed locals,
  saved cloud, API-key models — as selector-popup-style rows: click = use (cloud rows route through the same
  sign-in/upgrade gating as everywhere), hover ✕ on a saved-cloud row = un-save, hover ✕ on a local row =
  uninstall (confirm modal). A green "Active model" card at the top mirrors the picker's current selection.
  NOT search/facet-filtered; it's the always-true picker mirror. Search + the web-style facet rail live in the
  MAIN column now (the filters sit to the RIGHT of the results, matching chatoss.ai/models).
- **The chat pane** (resizable 440–700px via the drag handle, collapsible via the second window-controls
  toggle, width in `chatoss.models.chatPaneWidth.v1`) hosts the **Models agent** — see below.

### 🤖 The Models agent ("Model scout") — engine + tools
The chat helps the user pick models for a use case and manages the picker for them. Engine
(`useModelsChat.ts`, mounted at the App root like Kanban/Code so background turns survive section switches)
is a **near-clone of useKanbanChat** — same Codex-style tool loop, stream retries,
empty-reply guard, ask_question, and BOTH honesty invariants (replayTurns; once-per-turn self-verification —
here it triggers on `makesPickerClaims()` prose with no real mutation and confronts the model with
`list_picker`'s actual state). Differences:
- **Context = the picker, not a board**: every turn's system content carries the full `list_picker` listing
  (locals + saved cloud + API-key + active model) + a one-line catalog pointer; the gauge's category for it is
  `picker` (ContextPopover color in ModelsChatPane's CTX_COLORS).
- **Tools = `lib/modelsTools.ts`** (see the architecture map): reads are compact rows carrying ctx/caps/usage
  draw/benchmarks/rank/NEW/saved/active so the model compares without dumping; `use_model` on an unsaved cloud
  id implicitly saves it (the picker is saved-only — switching to an invisible model would confuse); cloud
  `use_model` errors helpfully when the user has no paid plan. Locals can't be pulled/uninstalled and API-key
  models can't be edited by the agent ON PURPOSE (destructive / Settings-owned) — the tool descriptions say
  where to do it, so the model explains instead of confabulating.
- **Web search**: same per-model split as every engine (client web tools via the signed-in Ollama daemon for
  local models; the `x-chatoss-web-search` header for cloud). The pane's globe shows when EITHER an Ollama
  account is signed in OR the user is on a paid plan (`webToggleVisible`) — paying users get server-side
  search with zero local setup. Its toggle state is per-section (`webSearchBySection.models`).
- **Persistence**: its own SQLite domain `models_chats` (registered in db.ts CONVERSATION_DOMAINS — lazy
  sidebar stubs — and CONTENT_FILES as `models-chats.json`, so File→Export/Import carries it). Conversations
  are switch/managed via a titlebar **History popover** (+ New chat), not a library sidebar.
- The catalog + enrichment the agent reads are self-loaded (module-cached) — the same public sources the page
  uses; if they fail, picker tools still work and search_models says the catalog is unavailable.

- **Saved is opt-in for cloud, automatic for local.** Installed local Ollama models ALWAYS appear in the picker
  (on disk = nothing to opt into). CLOUD (OpenRouter) models appear in the picker ONLY after the user **saves**
  one here. (One narrow exception: the once-per-install seed right after a LIVE upgrade — see "First run /
  onboarding".) Saved state = `lib/savedModels.ts` (localStorage `chatoss.savedModels.v1`, a snapshot per entry so a
  saved cloud row renders without a live catalog fetch — the id is all that matters for routing). Root state
  `savedModels` lives in `App.tsx`, threaded into `ModelsSection` **and** every picker (as `savedCloudModels(...)`).
- **The picker fits its longest model name — and never scrolls sideways (v1.36.0).** `.model-popover` is `width: max-content` between 360px and `MODEL_POPOVER_MAX_WIDTH` (440 — the owner's own `deepseek-v4.1-flash:cloud · cloud · 1M` row needs 424px on one line); past that the NAME wraps (`overflow-wrap: anywhere`, `flex: 0 1 auto`, the only thing on its line that yields) while its "· cloud · 1M" details stay beside its first line, and `.model-list` is `overflow-x: hidden`. Before, a fixed 360px with an unshrinkable name ran the text over the row's cloud icon and scrolled the list sideways. 🔴 Three traps: (1) under `max-content` a sentence's natural width is the whole sentence on one line — the cloud-unlock note alone pushed every picker to the cap — so prose in the picker carries `contain: inline-size` (`.model-cloud-unlock`, `.model-empty`, `.model-row-gate-msg`): it fills and wraps but never widens; (2) the width is HELD while open and only GROWS (re-measured with the held width dropped, before paint, whenever the row lists change — never while a filter is typed), so typing never makes it jump; (3) the inline `maxWidth` `EditComposerPopoverPortal` sets replaces the CSS cap, so the picker passes `maxWidthCap`, and the portal now MERGES the child's own style instead of dropping it. `scripts/e2e-model-picker-width.mjs` (28 checks, light + dark, incl. a signed-in paid user whose `:cloud` row sits in the main list) fails 11 checks on the v1.35 build — its first version counted only the NAME's lines and passed while "· 1M" sat on a line of its own, so it now counts the whole row line, requires every character inside its own column, and carries a control that squeezes the picker to prove the line check can fail.
- **The picker shows saved-only, intermixed.** `ModelSelector` (reworked to intermix cloud + local in one sorted
  list) is fed `savedCloudModelList` for its cloud rows instead of the live catalog, so installed locals + saved
  cloud models show together. The `cloudModelsForGate` FALLBACK was removed from the picker (no "preview" list);
  signed-in users also get a "Browse & save in the Models app" row (`onOpenModelsApp` → `setSection('models')`).
  A user who can't run cloud models (signed out / free) gets the greyed-out "Cloud models" group + unlock
  push instead (curated flagships from the live catalog — see "First run / onboarding"). **NB:** the gated `fetchCloudModels`/`cloudModels`/`cloudFullCatalog`
  machinery in `App.tsx` is deliberately KEPT (it's entangled with the cloud-auth flow) — `cloudFullCatalog` now
  feeds the Models app as an instant-display seed rather than the picker.
- **Browsing works for ANYONE (incl. free/signed-out).** The gated `/api/models` 401s free/unauthenticated users,
  so browsing uses a **public** path: `GET /api/models?browse=1` (no auth, no tier gate — same price-filtered
  catalog; *running* a cloud model is still gated by `/api/chat`, so browsing ≠ access). Desktop:
  `fetchBrowsableCloudModels()` in `lib/cloud.ts`, fetched inside `ModelsSection` (module-cached), seeded by the
  gated catalog for signed-in users.
- **Delete has TWO meanings — keep them separate.** "Remove from selector" (un-save; instant) vs "Uninstall"
  (removes local weights from disk, frees GB, routes through the confirm dialog). Cloud = un-save only.
- **Local discovery** = installed (`/api/tags`) + type-any-name → Pull. There is **no in-app suggested-pulls
  list** (the old `SUGGESTED_PULLS` was removed): there's no documented public JSON API for the Ollama registry
  search — it's an HTML page, and fetching it cross-origin from the WKWebView is CORS-fragile — so the "Add a
  local model" group is just a prominent **"Browse ollama.com ↗"** link (`openExternal(OLLAMA_SEARCH_URL)`) plus
  the type-any-name Pull box. Reuses the app-root `pulls` state + `handlePullModel`; in-progress pulls surface in
  that group too. If you ever find a reliable, CORS-safe registry listing, this is where an inline list would go.
- **The picker mirror = the SIDEBAR (since 2026-07-15; it was a pinned "In your picker" section before).**
  Installed locals (always) ∪ saved cloud (`savedCloudModels(savedModels)`) ∪ the user's API-key models
  (`customModelRows()` from `lib/apiKeys.ts`, self-read + refreshed on its change event, like `ModelSelector`).
  It's where the user CURATES: hover ✕ un-saves a cloud row, and the browse lists carry **+ Save** ("add to
  picker"). Per the owner's decision (2026-07-14) **locals are NOT curated/hideable** — every installed Ollama
  model always appears (they run on the local Ollama API; Uninstall lives in the main Local view), and API-key
  models likewise always appear (add/remove them in Settings → API Keys). So `savedModels.ts` still tracks
  cloud only — no selected/hidden-local state was added.

### The Models app redesign (2026-07-14, web-parity refresh 2026-12-10) — how discovery works now
Rebuilt off the Kanban card "The Models app ui/ux is terrible… too many models without any filters." The catalog
is ~320 models, so the landing view is curated discovery, not a flat dump. Everything lives in
`src/models/ModelsSection.tsx` + `models.css` + **`src/lib/modelMeta.ts`** (the new data lib).
- **🔴 NO DOLLAR AMOUNTS ANYWHERE (owner rule).** Model cost renders ONLY as a relative **usage draw** level —
  `very-low | low | medium | high | very-high` — computed by `usageDrawFromPricing()` in `lib/modelMeta.ts` from
  the catalog's per-token pricing (blended 75% prompt / 25% completion $/M; thresholds 0.25 / 1.25 / 4 / 10,
  picked from the live catalog distribution; negative pricing = variable sentinel → no meter). Rendered as a
  5-bar `UsageMeter` (+ "Free · no plan usage" on locals). Account usage elsewhere is already %-of-plan only
  (SettingsModal/CloudLoginSheet). Upstream model descriptions are SCRUBBED (`clipDescription` drops
  $-containing sentences + bare URLs). Don't reintroduce $ figures in any UI.
- **🔴 Description truncation is UPSTREAM, not ours.** OpenRouter's public `/api/v1/models` `description` field is
  ITSELF a ~225-char blurb that ends in "…" when the vendor wrote a longer one — the complete write-up only exists
  on the (CORS-blocked) website HTML, NOT the API (confirmed: the single-model `/api/v1/model/{author}/{slug}`
  endpoint has no `long_description` field either). So "Read more" can't reveal text we don't have. `modelMeta.ts`
  detects upstream truncation (`descriptionTruncated` when the raw ends in …/...) and, in that case, stores the
  WHOLE API blurb un-clipped as `description` (so the user sees the most we have) and sets `fullDescription` to
  undefined — the UI then shows a muted **"View full on openrouter.ai ↗"** link (`openExternal`) instead of a
  no-op "Read more". `fullDescription` is only populated when the upstream did NOT truncate AND scrubbing yields
  more than the clipped blurb (then "Read more" genuinely expands the full text).
- **Web-parity landing surface (2026-12-10).** The Discover tab now mirrors
  `chatoss.ai/models`: a **Live frontier snapshot** (top six by Artificial
  Analysis Intelligence Index with All/Open/Closed scopes), a 2×2 set of
  category winners (smartest open-weight, best low-usage coder, #1
  intelligence, newest frontier release), then one unified list/table sorted
  by the web's composite score. The old "Popular this week / New releases /
  Top open / Top closed / Best at coding by usage" stack was removed — it
  repeated the same rows and made the app feel like a directory, not a
  discovery tool. **Sort** is a toolbar dropdown: popular / newest /
  intelligence / agentic coding / usage / context / name. **List/Table** is
  a toolbar toggle; table headers are also sort controls.
- **🔴 "Popular" now matches the website, not a stale id list.** The old
  `POPULAR_MODEL_IDS` snapshot was deleted from the ranking path. The live
  formula (same as the web's `enrichModel`) is:
  `curated boost (or catalog-order baseline) + agenticCodingIndex*3 +
  intelligenceIndex*4 + sweVerified*1.5 - variantPenalty`. The curated
  boost table + `agenticId`/`sweId` mapping in `lib/modelMeta.ts` is
  transcribed from `chat-oss-web-app/lib/models-catalog.ts`; refresh both
  together. `fetchModelMeta()` joins the public OpenRouter payload with
  **`https://chatoss.ai/api/benchmarks`** and computes the exact ChatOSS
  Agentic Coding Index (mean of the four audited percentiles, only when
  4/4 evidence exists) so desktop and web scores agree. Verified against
  the live website on 2026-12-10: the top-30 popularity scores matched.
- **Sort by Intelligence Index / Agentic Coding.** `intelligenceIndexFor()`
  reads `benchmarks.artificial_analysis.intelligence_index`;
  `codingIndexFor()` prefers the audited ChatOSS agentic index, then
  Artificial Analysis agentic/coding, then published SWE-bench. The Models
  agent (`modelsTools.ts`) exposes the same sorts/scores, so chat and UI
  cannot drift.
- **Web-style facet rail on the RIGHT.** `models-content` is
  `[results | .models-filters]` (`.models-main-body` order:1,
  `.models-filters` order:2, border-left). Facets: Model type
  (Any/Open/Closed), Families & labs (provider chips), Usage tier,
  Capabilities, Context window, and Show batch/router variants. Local view
  keeps only capability/context (the others don't apply to local models).
  A toolbar "Filters" button collapses the rail for narrow windows; CSS
  container queries restack the frontier when the PANE (not the window) is
  narrow. Search still doubles as pull-by-name; the Source tabs moved into
  the header.
- **Rows/cards.** Provider monograms (`ProviderMark`, deterministic hue by
  lab) replace the web's logo component offline. Cloud rows show short
  name + provider + full id, open/closed, capabilities, context, parameter
  summary, usage draw, Intel/Coding/SWE chips, release age, and New/In use
  badges. Saved rows rejoin the live catalog by id so pricing/caps stay
  fresh. The table is the dense OpenRouter-style alternative with sortable
  headers and an inline Save toggle.
- **Single-model detail screen.** Clicking a row opens Overview / Specs &
  capabilities / Benchmarks / Providers. Benchmarks now uses the same
  `agenticCodingIndex` / `intelligenceIndexFor` / `sweScoreFor` /
  `codingIndexFor` accessors as the list, so the detail and Popular score
  cannot disagree. Specs carries the live popularity rank.
- **Newest** = real release dates. `fetchModelMeta()` joins `created` from
  the public model index; if it fails, blurbs/newest/scores degrade
  independently and the rest still works. "New" chip = created within 30
  days (`isNewModel`). Keep "OpenRouter" OUT of user-facing copy.
- **Facets** are session-only: capabilities (multi, AND), usage draw,
  provider, model type, min context (128K+/256K+/1M+ single), and variant
  visibility. They apply to all cloud lists; capabilities+context also to
  Local (usage draw never hides locals — they're free). Unknown-score rows
  sink to the bottom of every sort.
- **Row anatomy** (`.models-group-list` = one bordered container, hairline-divided `.model-card` rows — not
  boxy per-card borders): name + cloud/key glyph + "New"/"In use" chips → 2-line clamped description → meta row
  of colored capability chips (`.mcap--thinking|tools|vision|audio` — local classes, NOT the picker's global
  `.cap-badge`), context, UsageMeter, bench chips, inline mono id. Saved-snapshot rows re-join the live catalog
  by id inside `renderCloudCard` so pricing/caps stay fresh. Active model = green inset bar (`is-active`).

### 🔴 Adding a top-level section — the allowlist checklist (miss one → silent misroute to Chat)
Several spots are explicit allowlists or terminal-`else` ternaries; a new section missing from any won't error, it
silently falls back. When adding/renaming a section, update ALL of:
1. `AppSection` union + a pill & glyph in `src/components/SectionSwitcher.tsx`.
2. `loadSection()` whitelist **and** the `switch-section` deep-link listener whitelist (both `App.tsx`).
3. `dockOpen` ternary (`App.tsx`) — nested with the last section as terminal `else`; add a branch or the new
   section inherits the previous one's sidebar-open state (dock/switcher may not show).
4. A `…SidebarOpen` state + `onSidebarOpenChange` prop so the dock rides with the section's sidebar.
5. Render `{section === '…' && <…Section/>}` + an `.app-shell--…` className in the shell.
6. CSS: `.app-shell.app-shell--… { grid-template-rows: minmax(0,1fr) }` — the WKWebView row-track gotcha (see the
   dock section); `.…-shell` its own grid. Without it the main column overflows under the dock.
7. Native menu: a `section_…` item in the **Apps** submenu + a `"section_…" => emit("switch-section", "…")` arm
   (`src-tauri/src/main.rs`). Menu events only fire in the packaged app, not the Vite preview.
8. `lib/appRegistry.ts` `BUILTIN_APPS` (the OS registry decides WHICH apps get a dock pill),
   `lib/appManifest.ts` `SUPERSEDABLE_MODULES`, and `lib/useWebSearchPrefs.ts` `WEB_SEARCH_SECTIONS`.

**🔴 REMOVING a section runs this list in reverse — miss one and the failure is silent, not loud.** A
stale id left in `loadSection()`'s whitelist boots the shell into a section that renders nothing (a blank
`app-shell`); one left in the `switch-section` whitelist does the same from the native menu. Both are
locked by `src/lib/sectionState.test.ts`. Removing an app is a UI/routing removal only — **never drop its
SQLite domains or storage keys** (customers are using the app; leave the data intact and inert so the
feature can be rebuilt against it).

## 📏 The context architecture (gauge, aging, compaction — don't let these drift)

Built 2026-07-13 after a real failure: a long Code chat's footer gauge read **"50k / 262.1k"** while the
cloud provider counted ~272k real tokens and rejected the send ("exceeded max context length by 9815
tokens"). Root cause: the gauge estimated the DISPLAY transcript (`message.content`, whose `⚙ tool —
result` lines are one-liners) while the request replayed each turn's full **`replayTurns`** tool
exchange — entire file dumps, command output, `write_file` bodies in `tool_calls` JSON — plus the
advertised tool-definition schemas, none of which were counted. `fitToContext` trimmed against the same
under-count, so nothing was trimmed and the provider said no.

**🔴 THE INVARIANT: every token estimate must price the REQUEST runTurn actually sends — the expanded
(and aged) `replayTurns`, the `tool_calls` argument JSON, the tool schemas, the compaction summary —
never the display transcript.** If you add anything new to a request (a new preamble, a new tool, a new
always-attached block), add it to that engine's `tokenUsage` memo in the same change, or the gauge lies
again. In Code, tools are assembled ONCE in `assembleCodeTools()` (useChat.ts) and shared by the
request, the pre-send budget check, and the gauge — keep it that way.

**🔴 The WINDOW (the gauge's denominator + fitToContext's budget) is cloud-aware — resolve it via
`resolveModelContextLength()` (`lib/modelContext.ts`), never bare `getModelContextLength()`.** Ollama's
`/api/show` only knows LOCAL models; for a cloud (OpenRouter) id it returns null, so `contextWindow(null)`
collapses to `DEFAULT_CONTEXT` (4096) — the gauge shows ~4k for a 1M-context cloud model AND `fitToContext`
truncates the cloud conversation to ~4k (fixed 2026-07-14). The resolver reads a cloud model's real
`contextLength` from the cloud catalogs (live `/api/models`, the user's saved shortlist via
`savedCloudModels()`, then the hardcoded fallback), resolves custom `userkey::` models via
`customModelContextLength()` (`lib/apiKeys.ts`) — the provider's optional **Context window** field
(Settings → API Keys) else `CUSTOM_MODEL_DEFAULT_CONTEXT` (128k); they used to short-circuit to null,
which pegged the gauge at ~99% and trimmed real history to ~4k for every bring-your-own-key model
(fixed 2026-07-14, v0.4.0) — and only hits Ollama for local tags (incl. `:cloud`-suffixed
Ollama-cloud models, which `/api/show` DOES answer). `contextIndependentOfOllama()` lets the gauge effect
resolve a cloud/custom window even while the daemon is offline. All three engines' gauge effect + runTurn
`fitToContext` + Code's compaction go through it — if you add another spot that needs a model's window,
use the resolver, not `getModelContextLength`.

Three layers keep "context length exceeded" unreachable (cheapest first; `lib/compaction.ts` header
documents the same):

1. **Accounting (`lib/context.ts`).** `estimateTurnTokens` counts `tool_calls` JSON;
   `estimateToolDefTokens` prices the advertised schemas (a Code turn advertises ~20 tools — several KB
   every request); `CHARS_PER_TOKEN` is 3.5 (code/JSON tokenize hotter than English prose);
   `requestBudget(window, toolTokens)` = window − 10% provider-tokenizer safety margin − tool schemas −
   reply reserve, and is THE trimming line — `fitToContext(messages, modelContext, { toolTokens })`
   uses it, and pre-send checks must use the same function, never a re-derived formula.
2. **Aging (`lib/history.ts`).** `buildHistoryTurns(history, AGE_DEFAULTS)` elides bulky stale tool
   results (> `minChars` = 600, keeping a short head as a hint) and replaces oversized `tool_call` string
   args with a head-less placeholder, in all but the newest `keepRecentMessages` messages — the
   cross-turn analog of `lib/toolFold.ts` (which folds within a turn). The model can always re-run a tool.
   Deterministic, no AI, applied in ALL THREE engines' request builds AND gauges. Gauges pass
   `{ ...AGE_DEFAULTS, forEstimate: true }` — `forEstimate` skips base64-encoding images (only their count
   is priced) so a streaming re-render doesn't re-encode megabyte data URLs; **never** pass `forEstimate`
   on a real request.
   **🔴 AN AGED ARGUMENT MUST NOT LOOK LIKE ABBREVIATED CONTENT — models imitate their own history
   (v1.28.5).** Through v1.28.4 an old call's long arg replayed as `<first 240 chars>…[elided stale
   content]`. A model reads its own replayed calls as the example of how it calls tools, so glm-5.2 and
   deepseek-v4.1-flash began ending NEW args the same way: 220–400 chars of real text, then the marker.
   Every tool saved exactly what it was sent. Truncated source files, `edit_file` replacements, MEMORY.md
   notes, heredoc commands and Kanban cards were all saved that way, and a Kanban card from the owner's
   own planning session was one of them. Two layers now:
   - **Aging keeps NO head.** The arg becomes `agedArgPlaceholder(n)`
     (`⟨omitted from history replay: n chars — …⟩`, `lib/historyPlaceholder.ts`), which reads as a note
     about history rather than content.
   - **The dispatch loop refuses a call whose string argument ENDS with either form.** The check runs
     first, before every mode gate and handler, for every tool (`turn/historyPlaceholderGuard.ts`), and
     the model is told to resend the full text. Read-only tools (`ORCHESTRATOR_READ_ONLY_TOOLS`) are
     exempt, so an agent can still `search` for the marker. It is **end-anchored** on purpose: every
     corrupted call ended with the marker, and every legitimate mention (agents editing `history.ts`,
     notes about the bug) has it mid-text.

   The detector must keep recognising the LEGACY suffix forever. Stored recent history is replayed
   verbatim, including the model's own past corrupted calls, and it keeps copying them.

   **Evidence:** replaying all 74,699 stored tool calls through the guard refused exactly the 33 corrupted
   ones: 0 false positives, 0 misses, and 15 legitimate mid-text mentions allowed. The corrupted cuts fell
   at different lengths (222–400), while aging always cuts at exactly 240, which is how it was known the
   model wrote them. Guards: `lib/historyPlaceholder.test.ts` (including a `buildHistoryTurns` round trip)
   and `turn/historyPlaceholderGuard.test.ts` (including a source-order check on the `useChat.ts` wiring).
   **General rule: anything the engine writes INTO the model's own prior turns is a pattern the model
   will reproduce.** Make it unmistakably not-content, and refuse its reproduction at dispatch.
   **🔴 PER-MESSAGE REPLAY BUDGET** (`boundReplayToolResults` in `lib/history.ts`, added 2026-08 after the
   2.6M-token bug): aging above is per-MESSAGE — a "recent" message (within `keepRecentMessages`) has NONE
   of its tool results elided. That was fine when a turn held a handful of calls, but a single agentic
   turn can make 70+ tool calls, each returning up to ~200k chars — all in ONE assistant message's
   `replayTurns`. Because that message is the most-recent one, aging skips it entirely, so the gauge and
   the next request replay every byte verbatim → 2.6M tokens in "Tool results", blowing even a 1M-window
   model. `boundReplayToolResults` caps the TOTAL tool-result chars across one message's `replayTurns`
   (`REPLAY_TOOL_BUDGET_CHARS = 15_000`, ~4.3k tokens — lowered from 30k 2026-08 after a real session
   measured 396k chars of tool results), eliding the OLDEST verbatim results first (the newest stay
   full — they're the model's active working set). It runs for EVERY message with `replayTurns`,
   recent or not, on top of the per-message aging. **If you add a new engine that builds its own request
   from `replayTurns`, it gets this for free via `buildHistoryTurns` — but it MUST also cap each result
   at push time (next bullet).**
   **🔴 PER-RESULT CAP** (`capToolResult` in `lib/context.ts`): every engine MUST run each tool result
   through `capToolResult(result, toolName)` BEFORE pushing it to `messages`/`workingMessages`. This is
   defense-in-depth: the Rust layer caps `run_command` at 200k chars, the Code engine caps it again at 8k
   (`MAX_COMMAND_OUTPUT`, head+tail: keep ~1k head + ~3k tail via `trimCommandOutput`), but
   `read_file`/`search`/`list_dir`/MCP/app/web tools had NO cap — a single result could be tens of
   thousands of chars, and dozens of those in one turn is what blew the limit. `capToolResult` is now
   **tool-aware** (2026-08, after the 396k-char session: search 55%, run_command 21%, read_file 9%):
   `search` → 4k head+tail (head ~1.5k, tail ~2.5k — the head is the first matches, the tail the deepest),
   `check_subagent` → 6k head+tail (head ~2k, tail ~4k — the sub-agent's final report is at the END, so a
   head-only trim would drop the conclusion), every other tool → the 12k head trim
   (`MAX_TOOL_RESULT_CHARS`). `chatApi.runTurn` (Create engine + external .aip apps) also had NO
   `fitToContext` at all — it now trims each round via `fitToContext` AND caps every result. A new engine
   must do both: `capToolResult` at every `messages.push({ role: 'tool', … })` site, and `fitToContext`
   before every `streamChat` call.
3. **Compaction (`lib/compaction.ts` + `useChat.ts` — Code only for now).** Past
   `COMPACT_SOFT_FRACTION` (60%) of the window at turn end, `onContextPressure` fires a **background**
   `compactConversation()`: a second model call summarizes everything but the last
   `KEEP_RECENT_MESSAGES` (6) messages into a dense structured summary persisted as
   `CodeConversation.compaction`. Requests then send the summary **inside the system message** (the
   head `fitToContext` always keeps — as a separate turn it would be the oldest middle message and the
   first thing trimmed) + only the messages after the anchor. Key properties: **the stored transcript
   is never mutated** (the user still sees full history); the summary is **cumulative** (the next
   compaction chains the prior summary in, so durable facts survive — this is the chat's long-term
   memory); it's **anchored by message id** (`upToMessageId`) and resolved at request build, so an
   edit/rewind that discards the anchor simply makes it inert (full replay) until a background pass
   rebuilds it — no invalidation bookkeeping; runTurn also drops an unresolvable compaction when it
   rewrites `messages`. A **pre-send guard** in runTurn compacts synchronously (same model) when even
   the aged+compacted request exceeds `requestBudget`, then rebuilds; failure falls through to
   trimming. In-flight compactions are deduped per conversation (`compactingRef`);
   `engine.isCompacting` surfaces it. Chat/Kanban conversations rarely carry huge tool results, so they
   rely on layers 1+2 + trimming — wire compaction there the same way if that changes.
   **MANUAL compaction (`compactNow` in `useChat.ts`) is the SAME pass, user-started**: the token
   gauge's **Compact** button (`ContextPopover`, Code pane) and typing **`/compact`** in the composer
   (a whole-input command intercepted in `CodeChatPane.handleSend` before any send — the constant
   `COMPACT_SLASH_COMMAND` in `codeEngineTypes.ts` is shared with the slash palette in `Composer.tsx`,
   where '/compact' appears as a palette row) both call `engine.compactNow()`. It reuses
   `compactConversation()` — same target pick (`pickCompactionTarget`), same request builder, same
   anchor + persistence — and adds only: "nothing to compact" is decided BEFORE any model call (so a
   too-short chat costs nothing), a live turn or an in-flight compaction is refused up front (the
   automatic pass also only runs around turn end), and the outcome ('compacted' | 'nothing' | 'running'
   | 'busy' | 'failed', `ManualCompactionOutcome`) is reported — every non-success lands as a
   transcript notice via `noticeInConversation`, so a typed command never silently does nothing.
   🔴 **The summarization transcript includes the covered turns' real TOOL CALLS AND RESULTS**:
   `buildCompactionRequest` appends a bounded per-message digest of `replayTurns`
   (`describeToolExchange` in `lib/compaction.ts` — results clipped head+tail, per-message cap
   `MAX_TOOL_EXCHANGE_CHARS`), so the summary compresses what the tools actually returned, not just the
   display one-liners. Manual, pre-send and background compactions all share that one builder.
   🔴 **OVERSIZE MESSAGES are exempt from "the newest messages always replay in full" (v1.31.4).** A chat
   whose newest message is ONE enormous paste (the owner's: ~700k) sits inside the protected
   `KEEP_RECENT_MESSAGES` window and is far shorter than `MIN_NEW_MESSAGES`, so `/compact` answered "too short
   for a summary" and the paste replayed in full on every turn. `pickCompactionTarget` now also considers the
   NEWEST message at/after the existing anchor whose estimate is ≥ `OVERSIZE_MESSAGE_TOKENS` (200k — absolute,
   not a window fraction) and anchors at the END OF THE ASSISTANT RUN that answers it, so the replay still opens
   on a user turn; the regular target wins when it already reaches further. A trailing oversize USER message
   nobody answered has no valid cut (→ "nothing"), and a user stopping the turn keeps an assistant reply
   (`_Stopped._`), which is exactly the anchor. "Oversize" prices display `content` + images ONLY — never
   `replayTurns` (a long agentic turn's STORED exchange is huge but its REPLAY is bounded by
   `boundReplayToolResults`, so pricing it would flag every busy turn). In `buildCompactionRequest` the paste gets
   up to `MAX_OVERSIZE_MESSAGE_CHARS` (60k, ≤ half the summarizer's readable window) of head+tail with a COUNTED
   marker (`…[middle truncated — N of M characters omitted]…`) instead of the ordinary 4k clip, and the
   oldest-first length cap never drops it while any ordinary chunk can go (it is usually the OLDEST chunk).
   Every engine's `compactConversation` goes through the same picker/builder, so Chat/Kanban/Models/Connect
   inherit it. Guard: `lib/compactionOversize.test.ts` (64 checks) + the end-to-end flow in
   `scripts/e2e-composer.mjs` scenario D (stopped 800k-char paste → gauge → Compact now / typed `/compact` →
   the summarizer sees the paste's head AND tail → the gauge drops → the NEXT request carries the summary, not
   the paste; the true pre-fix build fails it exactly as reported).
   **Known limits (left on purpose, from the v1.31.4 review):** (a) the threshold is ABSOLUTE — the owner named
   200k — so a 60k-token paste in a 64k-window model is not "oversize" and `/compact` still says "too short"
   there (trimming handles it; a `min(200k, ~0.4×window)` rule was considered). (b) The pre-send pass is deduped
   against an in-flight background pass (`compactingRef`): a follow-up sent while that is still summarizing is
   trimmed by `fitToContext` instead, and only the turn after benefits. (c) The pre-send `compactConversation`
   now takes the TURN's `AbortSignal` — it BLOCKS the send, and a chat with one oversize paste now reaches it
   (it used to bail with "nothing to compact"), so Stop has to be able to cancel the summarization; an abort
   lands in its catch → `false` → `streamAssistantReply` sees the same aborted signal and ends "Stopped".
   Pinned end to end by `e2e-composer.mjs` scenario H (the fake model holds the summarization open; Stop must
   ABORT it, end the turn "Stopped.", send nothing, and leave `/compact` usable) — a call-site string check
   alone stays green if `compactConversation` stops forwarding the signal to `streamChat`.

**The clickable gauge.** Each engine's `tokenUsage` is `{ used, limit, breakdown: ContextCategory[] }`;
clicking the footer gauge (all three panes, rule 7) opens `ContextPopover` — system prompt / project
context / board snapshot / attachments / tool definitions / compacted summary / messages / tool results
/ free space, with counts, %, and a stacked bar. The component is duplicated per pane
(small-presentational convention, like Lightbox); `.ctxpop*` styles are global in App.css; category
colors come from each pane's `CTX_COLORS` map keyed by `ContextCategory.key`. If you add a breakdown
category, give it a key + color in all three panes. The Code pane's popover additionally carries the
**Compact** button — the manual-compaction entry point (see the compaction section above).

## 🟢 Background runs, per-conversation state & status dots

Both chat engines — the Chat section (`App.tsx`) and the Kanban agent (`useKanbanChat.ts`) — run conversations **concurrently and in the background**. The two engines are siblings with the same shape; touch them in tandem.

- **Engines live at the app root.** `App.tsx` calls `useKanbanStore()` + `useKanbanChat()` and passes `kanban`/`engine` into `<KanbanSection>` as props. This is load-bearing: `<KanbanSection>` unmounts on a section switch, so if the engine lived there a running Kanban turn would be orphaned. Keep both engines mounted in `App`.
- **Per-conversation run registry** (replaces the old single `isStreaming` + one abort ref). Each engine holds:
  - `runStatusById: Record<id, 'running' | 'awaiting'>` — React state; drives the sidebar dots + the composer (absent = idle).
  - `runsRef: Map<id, { abort: AbortController; answer?: (a: string | null) => void }>` — a ref with the live machinery per conversation.
  `runTurn` registers under its own `conversationId`; `send`/`editMessage` block only if *that* conversation is already live (others keep running). `stop(id?)` defaults to the chat on screen and tolerates being used as an onClick handler (it ignores a non-string arg). Local Ollama queues parallel requests, so there's no concurrency cap. `isStreaming`/`isActiveAwaiting` are derived for the chat **on screen** (the composer/transcript care about that one only).
- **Status dots** (`components/ConversationStatusDot.tsx`, used by both sidebars): `running` = three bouncing dots, `awaiting` = amber, `done` = green (finished while you weren't looking), `idle` = faint hollow ring. Display status is derived: `runStatusById[id] ?? (conversation.unread ? 'done' : 'idle')`. `unread` is a persisted field on the conversation, set on completion when the chat isn't on screen (the engine reads `section` + the active id via refs) and cleared when it's opened. Running/awaiting are in-memory only — a reload resets them (a dead stream isn't "running").
- **🟢 Cross-window run-status sync** (`lib/runStatusSync.ts`) — the third cross-window bus, sibling to `db.ts` `content-changed` (persisted domains) and `singletonSync.ts` `singleton-changed` (notify-seam singletons). `runStatusById` is per-window in-memory, so it can't ride content-sync; while a turn is live its window broadcasts `run-status-changed { source, section, entries }` (on every transition + a 7s heartbeat), and every OTHER window keeps a remote overlay keyed by conversationId (expire >20s, purge by source on `window-will-close`/`beforeunload run-status-clear`). Consumers merge the overlay: `runStatusById[id] ?? remoteRun.get(id)?.status ?? (unread ? 'done' : 'idle')` — so a run in another window lights the SAME sidebar/history dot + a read-only Code "Working…" indicator, while the green **unread** dot still rides content-sync (a finished run drops out of the overlay and the persisted `unread=true` lights green). Broadcast is wired once per engine in `App.tsx` (`useRunStatusBroadcast`); Code/Create also broadcast live tool/token counts off `message.turnLive`. Fully dormant off-desktop (empty overlay ⇒ single-window rendering byte-identical). Every consumer surface must stay overlay-aware: Chat/Code/Kanban/Create sidebar dots, Models/Connect/Auto history dots, the Code/Create transcript indicator. **The remote indicator is NOT a separate footer component** (that was the 2026-07 bug: `RemoteRunFooter` rendered outside `.code-chat-thread`, next to the Composer, so only its metrics span was visible with no spinner/label) — `CodeChatPane.tsx`'s `WorkingIndicator` (local turns' "Working…" row) takes optional `remote`/`awaiting` props instead, and the remote call site renders it inside `.code-chat-messages` right after the last turn, same classes as local plus a "· another window" tag/tooltip and no Stop. Local's own call site passes neither prop (both default `false`), so its DOM is unchanged.
- **`ask_question` tool** (`lib/askQuestion.ts`, `ASK_QUESTION_TOOL` + `ASK_QUESTION_HINT`) is advertised to **tool-capable models in both sections** so the AI can pause for a missing detail (this is the amber state). **Code command approvals** reuse this
same pause machinery but render a dedicated `.code-approval` terminal-style card instead of the amber block:
`approveCommand` sets the message's **`pendingCommand`** (the raw command) alongside the question, and the
card's **Run / Always allow / Decline** buttons answer `Approve`/`Deny` or an `__allowlist__:` pattern through the same `runsRef[id].answer` Promise.
**Free text typed into the composer while a COMMAND approval is pending declines the command AND carries the
text to the model as the user's next instruction** (quoted `> **You:** …` in the transcript, folded into the
tool result) — it used to be regex-matched against approve-words and anything else became a bare silent
"declined", losing the user's message. And in ALL THREE engines, a stale `'awaiting'` status with **no live
answer handler** (mid-teardown right after Stop) falls through to the normal send/queue path instead of
no-op-returning — the old unconditional return cleared the composer and swallowed the message entirely
(the "declined a command, stopped, sent a message, nothing happened" bug, fixed 2026-07-03). The loop, on that tool call, sets the message's `pendingQuestion`/`questionOptions`, flips status to `awaiting`, and `await`s a Promise stored in `runsRef[id].answer`; the composer's Send (while awaiting) and the quick-reply chips resolve it, the answer is folded into the reply + fed back as the tool result, and the turn re-streams. Stop resolves it with `null` to end cleanly. The Chat section grows a **minimal tool loop** only when the model supports tools (advertising `ask_question`, plus hybrid Kanban tools — see below); plain models stream exactly as before. Kanban advertises `ask_question` alongside the board tools and intercepts it in `streamAssistantReply` (like `plan_board`).
- **Model + reasoning are per-conversation.** Each conversation stores its own `model`/`think`; new/unset chats fall back to the app-wide last-used default. Picking a model or toggling reasoning stamps the chat **on screen** and updates the default (so the *next* new chat inherits it) — existing chats keep their own. `runTurn` also stamps the model/reasoning actually used, locking a chat in on first send. Derive capability gates, the token gauge, and the context window from the active conversation's model, not a global one. **Every picker row — local, custom-key, AND cloud — must call the same `ModelSelector.onSelect` callback.** A separate cloud callback bypassed Code/Kanban's engine and changed only the default, so the stored conversation model immediately won and cloud models could not be switched mid-chat. The shared chat-props `onModelChange` is only the app-wide-default setter; each section's engine wraps it to stamp its own active conversation (Code must receive raw `setModelName`, never Chat's `handleSelectModel`).
- **The sections' chat-props bundles come from ONE factory — never hand-roll another with its own dep array.** Kanban, Code, Create (Apps > Create), Models and Connect each need the same `KanbanChatProps` wiring (model list + picker handlers, pull/delete, connection label, prompt/reasoning defaults, cloud account state) and differ in exactly FOUR fields: `webSearchEnabled` / `onToggleWebSearch` (the globe is a per-section choice), `cloudFullCatalog` (Kanban/Code/Create/Models only), and `onOpenModelsApp` (Kanban/Code/Create only — Models omits it because it *is* that app). `App.tsx` builds the shared half once with **`useChatPropsBase()`** and each section adds its four with **`useChatProps(base, {...})`** (`lib/useChatProps.ts`). 🔴 **Why it's a factory and not six `useMemo`s:** it *was* six copies with six hand-written ~24-entry dep arrays, and `settings.orchestratorAlwaysDefaultModel` was read into all six and listed in NONE — flipping that setting rebuilt nothing, so all six engines kept the launch-time value. One mistake, six identical bugs. There is no lint net here (the repo has no eslint), so the factory deliberately has **no dep array at all**: `useShallowStable` memoizes each bundle on its own CONTENTS via `shallowEqualProps` (`lib/shallowProps.ts`, unit-tested with `npx tsx`), and the base/section split is derived from `KanbanChatProps` by `Omit`/`Pick`, so a field added to the consumer type won't compile until it's supplied exactly once. 🔴 **The counterpart rule: every value put into the base must be render-stable** (state / `useMemo` / `useCallback` / a primitive) — contents-based memoization turns one inline arrow into a fresh identity every render, and since the panes re-render per streamed token that lands as composer input lag. This is why `onOpenSettings`/`onCloudSignIn` are the hoisted `openSettings`/`openCloudLogin` callbacks and not `() => setSettingsOpen(true)`. Verify a change here by confirming the bundle identities DON'T churn across a render that changed nothing (e.g. toggling another section's globe) and DO change when a shared field moves. Per-section web-search state + its mount-stable handlers live in **`lib/useWebSearchPrefs.ts`** — derived from one `WEB_SEARCH_SECTIONS` list, which replaced seven copy-pasted `toggleWebSearchX` callbacks (same bug class, smaller).
- **Hybrid Kanban tool advertising — Chat and Code deliberately diverge** (Kanban's own section always passes `fullBoardMode: true` — unchanged, always ~32 tools). **Chat**: tool-capable models get read-only **`list_projects` / `get_board` / `open_project`** by default via **`filterKanbanTools()`** (`lib/kanbanTools.ts`); full board CRUD appears only when the user @-attaches a board, scoped to that single board (project-level tools `create_project`/`open_project`/`rename_project`/`delete_project` stay off even then). **Code is stricter: ZERO Kanban tools of any kind — not even the read-only trio — until the user @-attaches a board to that conversation**, and even then project-level tools never turn on. This isn't an oversight: Code has its own filesystem "projects" (folders), and Kanban tools sharing names like `open_project`/`create_project` let a tool-capable model confuse the two — asked to create a follow-up "task" for a code folder, it called Kanban's `create_project`/`delete_project`/`open_project` on that folder's path instead of `propose_task`, spiralling through create/delete loops. Fix lives in **`useChat.ts`**: the advertised `kanbanDefs` collapse to `[]` whenever `run.boardId === null` (never falls back to the globally-active Kanban board, only the @-attachment); the tool-dispatch switch backstops this with the same check plus an unconditional block on `HYBRID_PROJECT_TOOLS`, in case a model calls a tool that wasn't even offered. Hints: Chat uses **`BOARD_TOOLS_HINT` / `NO_BOARD_TOOLS_HINT`**; Code uses its own **`*_CODE` variants** (`NO_BOARD_TOOLS_HINT_CODE` tells the model no Kanban tools exist at all) **+ `PROPOSE_TASK_HINT`** — cross-repo/follow-up coding work belongs on a `propose_task` chip, never a Kanban card. Plan/Ask (Code only) narrows further to `get_board` alone when a board is attached, nothing when it isn't. **Honesty machinery (don't regress):** Chat carries board self-verification + annotation-stripped `replayTurns`; Code skips file self-verification when `boardMutated`. Shared helpers live in **`lib/kanbanTools.ts`**.
- **Sidebar recency is driven SOLELY by user clicks — `lastClickedAt`, never agent activity (all sections).** Each conversation stores **`lastClickedAt`**, stamped to `Date.now()` when the user clicks it in the sidebar (`openConversation`/each engine's `selectConversation`/`selectHistory`). `recencyKey()` (`lib/conversationRecency.ts`) returns `lastClickedAt ?? createdAt` — agent activity (`lastToolRunAt`, `updatedAt` churn during runs) is ignored entirely, so the Recent order is stable for the whole life of an agent run and rows never flash or leapfrog. This replaced the older activity-based sort (which keyed off `lastToolRunAt` while running / `updatedAt` otherwise) because, despite all the freeze/hold machinery below, freeze→hold transitions still caused visible reorders. The `lastToolRunAt` field is still stamped at turn start (harmless legacy) but no longer affects sorting. Conversations created before `lastClickedAt` existed (or never clicked) fall back to **`createdAt`, not `updatedAt`** — `updatedAt` churns on every stream chunk, so keying a never-clicked row off it still moved that row mid-run; `createdAt` never changes after creation, so those rows hold their slot until clicked. (`conversationRecency.test.ts` locks this.) Note the Auto/Models/Connect chat panes still hand-roll `lastClickedAt ?? updatedAt` inline instead of calling `recencyKey` — they have NOT been migrated to the `createdAt` fallback. Project groups in the Code sidebar sort by the max `lastClickedAt ?? createdAt` of their child chats (`lastActivity` in `CodeSidebar.tsx`), so clicking a chat inside a project also lifts that project's group — automatically. The `useFrozenOrderWhileRunning` freeze hook is KEPT (Option A) but is now effectively a no-op for reorders because the sort key (`lastClickedAt`) doesn't change during agent runs; the flicker disappears because the order literally doesn't change when agents run. Historical context on the freeze machinery (still in the code, still valuable to understand): Two granularity bugs live in this bullet's history — don't reintroduce either: (1) per-TOKEN `updatedAt` bumps flickered the sidebar every chunk; (2) per-TOOL-CALL `lastToolRunAt` bumps (the old `bumpToolRun`, removed 2026-07-03) made 2+ concurrently-running agents **leapfrog each other on every call** — constant reorders that re-entered the FLIP animation faster than it could finish, and the corrupted measurements made rows vanish ("sections flash and conversations momentarily disappear"). The FLIP hook (`lib/useFlipReorder.ts`, `will-change: transform` on `.conversation-row`) is hardened for re-entry anyway: it cancels the previous pending rAF and **clears in-flight transforms BEFORE measuring** (re-measuring mid-glide used to store transformed rects as the baseline, compounding offsets), skips any id rendered by two elements (a pinned chat appears in "Pinned" AND its project group — one rect can't drive both), and snaps moves taller than ~400px instead of flying rows across other groups. **The Code project-list freeze (`useFrozenOrderWhileRunning` in `CodeSidebar.tsx`, "Recently updated" sort) must seed its snapshot on the FIRST working render, not only when transitioning to idle** — `<CodeSidebar>` is conditionally rendered (`{s === 'code' && …}` in `App.tsx`), so it unmounts on a section switch and remounts when you return; if an agent was already running when it remounted, `isWorking` started `true` and the idle-only capture left `frozenRef` null, disarming the freeze so the project groups reordered freely on every recency churn (the "two running conversations' projects switch places over and over" flicker). The hook now seeds `frozenRef` during render when it's null while working, so a mid-run remount freezes from whatever order it first painted with. **The Code sidebar now freezes CONVERSATION order within each project too, not just the project-group order** — a second `useFrozenOrderWhileRunning` call (with a composite `${path}::${id}` key and the `prependNew` option) flattens every group's chats into one list, freezes that flat order while agents run + 3s hold, then splits it back. The old `sort => 0` shortcut only preserved the underlying array order, which cross-window content sync (`reconcileDomainChange` prepends remotely-saved rows) and the recency reflow the instant agents stopped could still churn — the "left section flashes conversations into different positions over and over while agents run" bug. `prependNew` lets a brand-new chat created mid-run appear at the top of its project right away (an addition isn't a "move") instead of being hidden until the freeze releases. **Two residual bugs in the freeze itself were fixed so the Code sidebar is genuinely still while agents run (the "left side jumps up and down continuously" report):** (a) the **first working frame flashed the live, re-sorted order** — `useFrozenOrderWhileRunning` armed `frozenActiveRef` in its `useEffect` (after paint), and the render path returned live `items` whenever `frozenActiveRef` was still false, so the seeding at the bottom of the render body was unreachable behind that early `return items`. With ~10 agents doing turns back-to-back, the gaps between turns let the post-work hold release and the next turn's first frame flashed again. The hook now seeds `frozenRef` and sets `frozenActiveRef`/`holdUntilRef` **during render** (before the `if (!frozenActiveRef) return items` check), so the FIRST working frame is already frozen — the effect only does hold/release bookkeeping. (b) the **3s post-work hold never actually held** — the idle branch of the effect recaptured `frozenRef = items` on EVERY idle render (the live, now-recency-sorted order), so even though `frozenActiveRef` stayed true through the hold the snapshot it replayed was the reflowed order; the list snapped to recency order the instant a run ended, not 3s later. The snapshot is now seeded only when null (mount), never overwritten during the hold, and `frozenActiveRef` is only dropped when `holdUntilRef === 0` (so a re-run of the effect mid-hold — as `items` changes — doesn't kill the hold). The order math is a pure exported `replayFrozenOrder(items, snapshot, keyFn, prependNew)` (unit-tested in `conversationRecency.test.ts`, runnable via `npx tsx`) so the freeze can be verified without a React environment.

- **🔴 THE 3-MINUTE POSITION GATE (owner-dictated, 2026-09-04) — this is now the ONLY mechanism that holds sidebar order. Do not add a second one.** The report: *"The left sidebar conversations flash up and down over and over while an AI agent is running and I scroll up and down in that section, sometimes without even scrolling."* The owner dictated the fix verbatim: **"Conversation and/or project position is only allowed to change position if there has been no AI agents running for at least 3 minutes."** Implementation:
  - **`ORDER_HOLD_MS = 180_000`** and **`nextFreezeGate(prev, isWorking, now, holdMs)`** in `lib/conversationRecency.ts` are the whole rule. `nextFreezeGate` is a PURE state machine (`{active, releaseAt}`) so the 3-minute timing is unit-testable with no React: anything running ⇒ gate shut + countdown **cleared** (this is what makes the 3 minutes **re-arm from the LAST agent, not the first**); work stopping ⇒ `releaseAt = now + holdMs`, still shut; the gate opens only once the FULL `holdMs` has elapsed with nothing running. `useFrozenOrderWhileRunning` is now a thin wrapper: it advances the gate DURING RENDER (so the first working frame is already gated) and schedules ONE release timer **keyed on `releaseAt`, never on `items`** — keying it on `items` (a fresh array every render) meant every re-render during the hold cleaned up the pending timeout without rescheduling, so the hold never released and the order froze forever. It also **drops the snapshot when the gate opens** (it used to keep a mount-time snapshot forever, so a chat you clicked while idle got yanked back to its old slot the moment an agent started).
  - **`prependNew` now defaults to TRUE.** With it false, `replayFrozenOrder` DROPS rows absent from the snapshot — which would silently delete a brand-new chat, or a row a widened search query just matched. An addition is not a "move".
  - **Every reorderable surface is gated**, all with `ORDER_HOLD_MS`: Chat (`App.tsx`), Kanban conversations **and** Kanban projects (`KanbanLibrarySidebar.tsx` — the project list had NO freeze at all before), `CodeSidebar.tsx` (×2, upgraded from its old 3 s hold), `models/ModelsChatPane.tsx` and `connect/ConnectChatPane.tsx` (which also stopped hand-rolling `lastClickedAt ?? updatedAt` and now call `compareByRecency`).
  - **🔴 `if (isWorking) return 0` is BANNED in every comparator** and `conversationRecency.test.ts` scans all five sidebar sources for it (comments stripped, plus kept-string control assertions). It reads like "don't reorder while agents run" but a *stable* sort turns it into **"use the RAW ARRAY ORDER"** — and that array is churned constantly by cross-window content sync (`reconcileDomainChange` prepends remotely-saved rows). That shortcut WAS the reported flash, and it survived several previous "fixes" because it looked like part of the solution. Stability comes from the gate, never from a comparator special-case.
  - **`isWorking` folds in the cross-window remote-run overlay** (`useRemoteRunStatus()`) on all five surfaces: a run in ANOTHER window churns this window's list through content sync while local `runStatusById` is empty, so without it the gate stayed open through exactly the churn it exists to absorb. In `App.tsx` this is why `const remoteRun = useRemoteRunStatus()` is hoisted up next to `remoteRunRef` instead of living with the rest of the cross-window wiring 3000 lines lower.
  - **Kanban project "recent" sort no longer reads `board.updatedAt`** — it uses a new **`KanbanBoard.lastClickedAt ?? createdAt`**, stamped only in `setActiveBoardId` (board clicked, or one of its chats opened). Every card/column/label/subtask/comment mutation bumps `updatedAt`, including the ~29 the Kanban agent performs per turn via `lib/kanbanTools.ts`, so the project list reordered underneath a working user. **Do NOT try to stop the `updatedAt` bumps instead**: `db.ts` uses `updatedAt` for cross-window last-write-wins reconciliation, there is no agent-vs-user origin channel in `KanbanStore` (28 methods, 5 inline bump sites, plus a second write path in `boardsApi.ts`), and `setActiveBoardId`'s bump is deliberate. Changing the SORT KEY is the fix; `updatedAt` stays intact.
  - **🔴 THE GATE WAS NOT THE WHOLE FLASH — `useFlipReorder` measured VIEWPORT coordinates.** After the
    3-minute gate shipped, the owner still reported: "conversations still flash up and down while an ai
    agent is working **if i scroll up or down in that section**." The position gate was working; the FLIP
    animation was inventing moves. `lib/useFlipReorder.ts` stored each row's
    `getBoundingClientRect().top` — a **viewport** coordinate — as its animation baseline. Scrolling the
    list shifts every row's viewport top by the scroll delta while **nothing moves in the layout**, so the
    next re-render measured that delta as `dy` and animated all ~150 rows back from
    `translateY(delta)` over 200ms. A wheel notch is 50–150px, i.e. squarely inside the 1..`MAX_FLIP_DY`
    (400px) animating window. Scrolling while IDLE looked fine only because nothing re-rendered to trigger
    a measurement — which is exactly why it read as "only while an agent is working": during a run there is
    a re-render every few hundred ms for status dots and token counts.
    **The fix:** positions are measured in the scroll container's LAYOUT space —
    `layoutTopOf(rect.top, containerTop, container.scrollTop)` — which is invariant to both scrolling and
    the container moving on screen. The container is resolved ONCE per effect run by walking up for the
    nearest `overflow-y: auto|scroll|overlay` ancestor (`.code-projects` in the Code sidebar; the
    `window.scrollY` fallback is correct when nothing scrolls, since then only the page can scroll).
    Measured against the real CSS + DOM: a 150px scroll now moves every row's measured position by **0px**,
    where the old code measured **150px** for all of them.
    **Two traps for anyone touching this file:** (a) `getComputedStyle` is called per CONTAINER, never per
    row — a 150-row loop of it forces a reflow per row; and (b) `useFlipReorder.test.ts` asserts the source
    still routes through `layoutTopOf` **and** reads `container.scrollTop` specifically — a mutation that
    replaced the read with `const scrollTop = 0` restored the bug while a bare `/scrollTop/` source match
    happily passed. One shared hook serves Chat, Code and Kanban, so this fixed all three at once.
  - **POSITION ONLY.** Status dots, spinners, unread badges, titles, message content and search/filter results MUST stay live — freezing those would be a worse bug. `replayFrozenOrder` maps frozen KEYS onto the CURRENT item objects, so every row renders fresh data in a fixed slot. And **search runs AFTER the gate** on every surface (`filter` preserves order), so a query changing the visible SET is never a "position change" — the gate only decides how the surviving rows are sequenced.

---

## ☁️ Ollama cloud models + web search (signed-in accounts)

> **🔴 FREE since v1.38.0 (2026-12-16, the open-source release) — this supersedes every "gated on a paid
> ChatOSS plan" statement below.** Ollama Cloud (`:cloud` tags, via the signed-in Ollama app or a manual
> Ollama API key) and BYOK API keys (Settings → API Keys) need NO ChatOSS account or plan: `streamChat` no longer
> reads `getCloudModelGate()` for `:cloud`, `ModelSelector` never locks/dims an Ollama row (the
> `lockedOllamaCloud` group is gone), Settings → API Keys has no sign-in/plan lock screen, and chat-API apps see
> `:cloud` models as `available`. Only **ChatOSS Cloud** (the OpenRouter proxy at chatoss.ai, `isCloudModel` ids)
> keeps its gate (`canRunCloud`, `cloudGate`). **The BYOK plan no longer exists** (retired in v1.38.0, with the
> web app's pricing page): `TierId` is `'free' | 'plus' | 'max'`, and `normalizeAccountStatus` (`lib/cloud.ts`)
> turns the `'byok'` plan the web app still reports for its few legacy holders into a plain Free account and drops
> the `byok` device-registry payload — no BYOK/lifetime/device-limit UI remains (`byokSurfaces.test.ts` pins that no
> source file reads `tier.id === 'byok'` again). `lib/freeOllamaCloudByok.test.ts` pins all of this — if you
> re-gate either path, that test must change deliberately. `isPrivateHostUrl` still scopes **Local Servers** to
> private hosts (the "free path" invariant below is now only a UI separation: remote providers go in API Keys).

> **🔴 Re-enabled + extended (2026-07-15, v0.4.0) — read this FIRST; the bullets below describe the original
> 2026-07-01 design.** Sprint 4 (`36efdc0`) had restricted Ollama Cloud (forced `:cloud` through the OpenRouter
> proxy + filtered it out of the picker). That's reverted and extended:
> - **Routing split (`streamChat`, `lib/ollama.ts`):** OpenRouter ids (`isCloudModel`, `cloud.ts`) → the ChatOSS
>   `/api/chat` proxy; Ollama `:cloud` tags (`isOllamaCloudModel`, `lib/ollamaCloud.ts`) → **native** — the
>   signed-in local daemon, OR a **manual Ollama API key** straight to `ollama.com/api/chat` (it reuses the
>   `custom_chat_stream` Rust byte-pipe; the NATIVE NDJSON stream is parsed in `ollamaCloud.ts`).
> - **(Superseded in v1.38.0 — now free, see the note above.) Was ALSO gated on a paid ChatOSS plan** (not just Ollama sign-in). The proxy enforces OpenRouter
>   server-side; the native daemon path has no proxy, so `streamChat` enforces it CLIENT-side via
>   `getCloudModelGate()` (`cloud.ts`, mirrored from `App.tsx`'s `cloudStatus`) — free users are blocked with a
>   `CloudProxyError` (rendered as the usual upgrade prompt) and the picker dims Ollama-cloud rows with an
>   Upgrade button (`ModelSelector`), exactly like OpenRouter. `:cloud` no longer routes to the proxy.
> - **Settings → API Keys has two sections:** "Ollama Cloud" (explainer + optional Ollama API key, stored via
>   `saveOllamaCloudKey` in `lib/ollamaCloud.ts`) and "OpenAI-Compatible API Keys" (the BYO providers). Both sit
>   behind the existing paid gate in `renderApiKeys` (removed in v1.38.0 — the tab is open to everyone) — which now lists only NON-local providers.
> - **Settings → Local Servers (added v1.6.0) is the FREE sibling tab** — no sign-in, no plan. It holds the
>   "Ollama server URL" field (moved out of General) plus "Local OpenAI-compatible servers" (KoboldCPP, LM
>   Studio, llama.cpp, vLLM, …). Local servers are ordinary `CustomProvider` rows with `local: true` in the
>   same `custom-providers.json` store, so the whole `userkey::` pipeline (picker rows, `streamCustomChat`,
>   the Rust byte-pipe, BYOK tool/thinking capabilities) is shared. Two invariants keep the free path from
>   becoming a free cloud-key proxy: (1) the base URL must pass `isPrivateHostUrl` (`lib/apiKeys.ts` —
>   loopback/RFC-1918/*.localhost/host.docker.internal), validated inline in Settings AND re-thrown at
>   request time in `streamCustomChat`; (2) only the UI differs — don't add a separate store. Local
>   providers may leave the API key EMPTY (KoboldCPP is keyless); `custom_chat_stream` (Rust) only sends the
>   Authorization header when a key exists. (The "Stop runaway thinking" toggle moved General → Agents here,
>   then was removed outright in v1.11.1 — see "Never time-cap reasoning".)
> - `listModels` no longer filters `:cloud`; `loadModels` re-merges `fetchCloudModels()` (daemon, signed-in) +
>   `listOllamaCloudModels()` (manual key, GET `/api/tags` via the `ollama_cloud_list` Rust command). Accurate
>   context is unchanged (`modelContext.ts` sizes `:cloud` via `/api/show`).
> - **Web search for `:cloud` uses the CLIENT-side daemon web tools (like local), NOT the OpenRouter server header** (fixed 2026-07-15). The web-search branching in all three engines keys on `isOpenRouter = isCloudModel(model)` (OpenRouter-only), NOT `isCloud`/`isCloudModelName` (which also matches `:cloud`) — so `:cloud` gets `web_search`/`web_fetch` advertised + executed via the local daemon (`/api/experimental/web_search`), gated on a signed-in Ollama account like local models. Regression it fixes: keying on `isCloud` gave `:cloud` NEITHER path (client tools suppressed as "cloud", server header never sent because `:cloud` routes natively). Keep the `isOpenRouter` vs `isCloud` split — non-web `isCloud` uses (thinking/tools/retries/thinkLevel) must stay on `isCloudModelName`.
> - Picker/Models UI: the selector shows an **"Ollama" tag** on Ollama local + `:cloud` rows, a **Delete** on `:cloud` rows (uninstall via `deleteModelIncludingCloud`, like locals), and a **Models-app link** by the Cloud toggle; the Models app sidebar groups locals+`:cloud` under **"Ollama Local & Cloud"** and has an editable **"Your API Key Models"** section (add/remove BYO model_names via `saveProviders`). (Saved-OpenRouter unsave from the *selector* isn't wired yet — it lives in the Models app's Save/Remove.)
> - **Proxy error contract (2026-07-17):** guard rejections from the web app carry string `error`/`message` fields plus `upgrade: true` only when it's genuinely a plan/usage gate; upstream OpenRouter failures are normalized server-side to `{ message, upgrade: false }` (see the web repo's AGENTS.md). Desktop parsing lives in the dependency-free **`lib/cloudErrors.ts`** (re-exported from `cloud.ts`; tested via `npx tsx src/lib/cloudErrors.test.ts`): never render a non-string error — raw OpenRouter `{ error: { message } }` bodies used to display **"[object Object]"** — and show the upgrade nudge ONLY on explicit `upgrade: true`. A transient provider 429 must not be dressed up as a usage-cap upsell (bit a Pro user at 26% usage on 2026-07-17).
> - **🔴 Banned models (owner decision 2026-07-24, v0.7.6–0.7.7):** xAI-, OpenAI-, Meta-, Meta-Llama-, and ByteDance-Seed-created models are banned platform-wide — they never appear, browse, save, or run anywhere in ChatOSS. The single choke point is **`isBannedModel(id)`** in `lib/cloud.ts`, keyed on the OpenRouter author prefix (`x-ai/`, `openai/`, `meta/`, `meta-llama/`, `bytedance-seed/` — ids are `author/slug`, so the prefix is the creator signal, not a reusable model name; a leading `~` alias/redirect marker is stripped before matching, so `~openai/…` is caught too). It filters `fetchCloudModels` + `fetchBrowsableCloudModels` (the browse catalog + picker source), strips `CLOUD_MODELS`/`FALLBACK_MODELS`, and `lib/savedModels.ts`'s `visibleSavedModels()`/`savedCloudModels()` hide any pre-ban save while `saveModel()` refuses a banned id. `streamChat` (`lib/ollama.ts`) throws a clear error if a banned id reaches the runtime (stale save, hand-edited chat). To add another banned creator, append its `author/` prefix to `BANNED_AUTHOR_PREFIXES`. Don't re-add `x-ai/*`, `openai/*`, `meta/*`, `meta-llama/*`, or `bytedance-seed/*` to `MODEL_BENCHMARKS` / `POPULAR_MODEL_IDS` / `STARTER_PICK_IDS` (`lib/modelMeta.ts`, `src/models/ModelsSection.tsx`) either — those entries were removed.
> - **🔴 BYOK tool-calling parity (fixed 2026-07-24, v0.7.6):** BYOK `userkey::` models are OpenAI-compatible, so — like cloud (OpenRouter) models — they support function calling + reasoning. But every engine's capability gate is `modelInfo.capabilities.includes('tools'|'thinking') || isCloud`, and a `userkey::` id is NOT a cloud id (`isCloud=false`) while custom models were loaded with `capabilities: []` (`App.tsx`). Result: `toolsEnabled=false` → NO tools advertised to a BYOK model → it could only narrate and stop, and the `customChat.ts`/`cloudStreamReducer.ts` tool-call protocol fixes were dead code for the BYOK path. Fix: custom models are now loaded with `capabilities: ['tools', 'thinking']` (`App.tsx`), so every engine's existing gate treats them like cloud. Also hardened `createCloudStreamReducer` (`lib/cloudStreamReducer.ts`): some servers (llama.cpp, vLLM, some Moonshot/Kimi deployments) stream `function.arguments` as a parsed JSON OBJECT, not a string fragment — the old `args += arguments` produced `"[object Object]"` and silently dropped every arg; strings now append verbatim and objects are `JSON.stringify`-ed (widened `CloudStreamEvent` type + 4 new reducer tests).

Everything below goes through the **local daemon** (`localhost:11434`) — for the AUTOMATIC path ChatOSS never
talks to ollama.com and never stores an API key (the manual-key path above is the exception). Signing in
(`ollama signin` or the Ollama app) is what unlocks the automatic path; the daemon forwards requests with the
account's credentials. Verified against Ollama 0.30.11 (2026-07-01):

- **`POST /api/me`** → `{name, email, plan}` when signed in ("free"/"pro"/"max"); non-OK/unreachable → treat as
  signed out. `fetchOllamaUser()` in `lib/ollama.ts`; `App.tsx` holds it as `ollamaUser` and gates everything on it.
- **`GET /api/experimental/model-recommendations`** → the same list the Ollama app's picker shows: cloud entries
  (`glm-5.2:cloud`, …, with `context_length` + `required_plan`) plus local suggestions (with `vram_bytes` — filtered
  out). `fetchCloudModels()` keeps only names matching `/[:-]cloud$/`.
- **Cloud models need NO pull**: `/api/show` and `/api/chat` both proxy an unpulled cloud model transparently
  (verified end-to-end). So `loadModels()` merges the cloud catalog into the picker list (`isCloud: true`, skipping
  names already in `/api/tags` — a pulled cloud manifest appears there) and `enrichModels()`'s `/api/show` pass
  works unchanged for capabilities (they report thinking/tools/vision) + context length. Cloud rows show a cloud
  glyph (swaps to **Delete** on hover, same as local rows) instead of a file size; delete goes through
  `deleteModelIncludingCloud()` — `/api/delete` on the manifest stub, or pull-then-delete when the model only
  lived in the recommendations catalog. Dismissed cloud names are also filtered from the catalog merge via
  `chatoss.hiddenCloudModels.v1` (cleared again if the user pulls the model back).
- **Picker filters (user-specified, don't regress):** models are sorted **alphabetically with cloud and local
  intermixed — NEVER cloud-grouped-first** (the user explicitly rejected that). A segmented **A–Z | Recent** sort
  (persisted `chatoss.modelSort.v1`; Recent ranks by `lib/modelRecents.ts`, updated on picker select AND at turn
  start in all three engines, unused models keeping A–Z order after the ranked ones) plus a **Cloud show/hide
  switch** (persisted `chatoss.cloudModels.v1`, default ON). (The old `.model-cloud-help` explainer is GONE since
  v1.28.2: with Cloud ON, a user who can't run cloud models gets the greyed-out "Cloud models" group + unlock push —
  see "First run / onboarding".) Those locked rows are the one sanctioned group and TRAIL the runnable list; runnable
  cloud rows stay intermixed.
- **`POST /api/experimental/web_search`** `{query, max_results}` → `{results: [{title,url,content}]}` and
  **`web_fetch`** `{url}` → `{title, content, links}` — proxied with the signed-in account, no key needed.
  `lib/webTools.ts` wraps these as `web_search`/`web_fetch` tool definitions + `executeWebTool()` (clips results
  to 2k chars each / fetches to 8k so small local contexts don't blow up). All THREE engines advertise them when
  `toolsEnabled && webSearchEnabled && webSearchAvailable` and dispatch them in their tool loops (read-only, so
  Code offers them in Plan/Ask too). `WEB_SEARCH_HINT` is added to the system prompt when on.
- **The globe toggle** (`.composer-globe-btn`, all three composers) renders only while signed in
  (`webSearchAvailable`); the on/off choice persists app-wide (`chatoss.webSearch.v1`). Plumbed via
  `KanbanChatProps` (webSearchAvailable/webSearchEnabled/onToggleWebSearch) and ChatPanel props.
- **Cloud errors are the daemon's own words** — e.g. HTTP 503 `{"error":"model X is temporarily overloaded,
  please retry shortly"}` (hit for real during development). `streamChat` now parses the error body (and
  in-stream `{"error":…}` events) into `StreamInterruptedError(message, preStream, serverResponded=true)`.
  All three catch handlers show a `serverResponded` message **verbatim** and do NOT flip the status to
  offline / advise `ollama serve` — the daemon answered, it isn't down. The Kanban/Code mid-stream retry
  (backoff ×3) applies to in-stream cloud hiccups too, which suits "please retry shortly". When the failing
  model is a cloud model (`isCloudModelName`), `cloudModelErrorHint()` (lib/ollama.ts) appends a
  "this cloud model is having trouble — try again or pick a different model" nudge so the user knows it's
  the model, not the daemon, and has a clear next step.

### ☁️ OpenRouter cloud chat path (the `/api/chat` proxy) — SSE ≠ Ollama NDJSON (don't regress)
Cloud (OpenRouter) models do NOT stream like local Ollama. `streamChat()` (lib/ollama.ts) delegates to
`streamCloudChat()` (lib/cloud.ts) for any `isCloudModelName` id; the web app's `/api/chat` proxies to
OpenRouter and streams **OpenAI-compatible SSE** (`data: {…}` chunk deltas), not Ollama NDJSON. Three
things bit us moving off Ollama cloud — keep them intact:
- **Forward the tools + convert the messages.** `streamCloudChat` MUST pass the engine's assembled `tools`
  to the proxy (they were dropped at first — the model was told it had tools it couldn't call) AND convert
  the engines' Ollama-shaped turns to OpenAI shape (`ollamaTurnsToOpenAI`): assistant `tool_calls` need an
  `id` + `type:'function'` + stringified `arguments`; tool results become `{role:'tool', tool_call_id}`
  (Ollama uses `tool_name`); user images become `image_url` parts. Local/Ollama paths are unchanged.
- **🔴 Emit tool calls on ANY finish_reason, not just `'tool_calls'`.** OpenRouter streams tool calls as
  FRAGMENTS across many deltas (`{index, id?, function:{name?, arguments?}}`). The reducer merges them and
  emits one complete list — but it must flush the moment ANY `finish_reason` arrives (GLM & others finish a
  tool-call turn with `'stop'`, or send the finish on a separate `choices:[]` usage chunk), plus a final
  end-of-stream flush for providers that just close the connection. Gating on `finish_reason==='tool_calls'`
  alone **silently dropped the calls** → the engine saw only prose, no tool ran, and the model spiraled into
  repeated "let me actually do it" replies (the "narrates but never acts" bug). Reasoning arrives as
  `delta.reasoning` OR `delta.reasoning_content`.
- **The reduction is a pure, tested module.** `lib/cloudStreamReducer.ts` (`createCloudStreamReducer`) holds
  the per-event logic with NO Vite/Tauri imports (only types), so `npx tsx src/lib/cloudStreamReducer.test.ts`
  exercises the finish-reason variants without the module graph — same pattern as `lib/statusPoll.ts`.
  `*.test.ts` is excluded from the build tsconfig, so tests don't break `tsc && vite build`.
- **🔴 Resolve cloud capabilities from the cloud catalog, not `/api/tags`.** OpenRouter ids do not exist in
  the local Ollama `models` list, so a local-only `modelInfo?.capabilities.includes('vision')` check resolves
  false and strips every image before `ollamaTurnsToOpenAI` can create its `image_url` parts — even for Kimi
  K2.7 Code and other vision models. Use `modelSupportsCapability()` (`lib/modelCapabilities.ts`) with BOTH
  local models and `cloudCapabilityModels` (saved shortlist ∪ live full catalog) in all three engines and
  composers; keep `cloudModels` itself saved-only so this never repopulates the picker. `savedCloudModels()`
  enriches older saved snapshots from `CLOUD_MODELS` so users do not need to remove/re-save them. Keep the
  local MLX vision block on top of that lookup.
- **Preserve the provider's tool-call id through the full manual loop.** ChatOSS deliberately does NOT use
  `@openrouter/agent` automatic execution: our tools act on local files/terminal/boards, so the desktop owns
  execution and reproduces the SDK's documented loop (model call → validate/execute locally → append result →
  call model again until final prose). `cloudStreamReducer` retains each streamed `tool_calls[].id`;
  `cloudMessages.ollamaTurnsToOpenAI()` replays assistant calls with that id and pairs each following result as
  `{role:'tool', tool_call_id:<same id>}`. Only calls that genuinely lack an id (older/Ollama history) get a
  stable synthetic fallback. Tools are sent on EVERY inference round. Tests:
  `cloudStreamReducer.test.ts` + `cloudMessages.test.ts`.
- **Code Agent/Auto cloud turns must act, not narrate forever.** For a clear action/investigation request,
  Code sends OpenRouter `tool_choice:'required'` on the initial round; after the first real call, later rounds
  return to auto so the model can finish in prose. `lib/outputGuard.ts` wraps the cloud stream with **two**
  repetition detectors that share one trip path (`RunawayOutputError`, carrying a `kind` of `'phrase'` or
  `'restatement'` so the engine picks the corrective nudge): (1) **phrase-loop** — aborts after four repeats of
  the same 7-word phrase (the "let me check… let me check…" narration loop), retried with a required tool call;
  (2) **context-salience** (`hasPriorAnswerRepetition`) — compares the streaming answer against the
  **immediately-preceding assistant message** via 4-word-shingle Jaccard overlap and trips at ≥60% (with a
  ≥60-shingle floor so short callbacks like "as I said above…" never trip). This catches the failure mode where a
  model **regurgitates its own previous answer verbatim/near-verbatim** on a weak follow-up — two full copies leave
  every 7-gram at count ~2, so the phrase-loop detector alone never trips. The engine threads the prior assistant
  message into `guardRunawayOutput` (computed once per round from the fitted messages); a `'restatement'` retry uses
  `RUNAWAY_RESTATEMENT_NUDGE` ("answer the new question, don't re-print the old answer") and deliberately does NOT
  force a tool call (the turn may be conversational). The guard also catches short replies that end with an
  unfulfilled "let me inspect/run/edit…" promise. This is **cloud-only** in `useChat.ts`; local Ollama still
  uses its original NDJSON `/api/chat` body and native tool loop unchanged. The cloud branch also forwards the
  user's `think` selection as OpenRouter `reasoning` (`effort` / `enabled`), which was previously silently
  ignored. Test the guard with `npx tsx src/lib/outputGuard.test.ts`.
- **🔴 `tool_choice:'required'` + OpenRouter SERVER tools = hard 400 "Server tool request failed."** The two
  features above are individually fine and shipped separately, but they collide. The proxy injects OpenRouter's
  server-side web tools (`openrouter:web_search` / `openrouter:web_fetch`) on **every paid-cloud request** —
  `webSearch = toolsEnabled && (paidCloud || webToggleOn)` in `useChat.ts`, so it is on even when the user
  never touched the globe. Combine that with the `tool_choice:'required'` nudge and OpenRouter returns
  `{"error":{"message":"Server tool request failed","code":400}}`. The same request with `tool_choice:'auto'`
  (or absent) succeeds. **The error string never mentions `tool_choice`** — it blames the server tool, which is
  why this reads as a web-search/provider problem and sent one investigation down a wrong path (a
  `reasoning_content`-replay theory; DeepSeek multi-turn tool calls work fine *without* `reasoning_content`,
  so v1.8.7's change is inert, not the fix). Independently, DeepSeek thinking mode 400s on the forcing value
  by itself: "Thinking mode does not support this tool_choice". Because the forcing is triggered by the
  *wording* of the user's message (`requestsToolAction`), one conversation works on one turn and dies on the
  next — the exact reported symptom. **Handled in two places, keep both:** `lib/toolChoiceSupport.ts` (mirrors
  `reasoningSupport.ts`) recognizes both rejections, seeds DeepSeek as locked, learns any other model from one
  live rejection, and `streamCloudChat`'s **degrade-and-retry ladder** drops `reasoning` and/or the forced
  `tool_choice` one at a time (bounded at two retries) instead of killing the turn; and the proxy
  (`chat-oss-web-app/lib/web-search.ts`) drops `tool_choice:'required'` whenever it injects server tools, which
  covers desktops that have not updated. The forcing is only an anti-narration nudge — losing it costs a nudge,
  the 400 costs the whole turn. Tests: `npx tsx src/lib/toolChoiceSupport.test.ts`. Reproduce/verify any change
  here against the live API (a unit test cannot see a provider's 400): post the same body twice, once with
  `tool_choice:'required'` + the two `openrouter:*` tools and once without, and diff the statuses.
- **Some models are THINKING-LOCKED (reasoning cannot be disabled) — handled gracefully.** Gemini
  3.5 Flash 400s with "Reasoning is mandatory for this endpoint and cannot be disabled" when a request carries
  a reasoning-disable (`reasoning: { effort: 'none' }`); Ollama's gpt-oss family always thinks too. All in
  `lib/reasoningSupport.ts` (dependency-free, `npx tsx src/lib/reasoningSupport.test.ts`):
  `isReasoningLocked(model)` — seed patterns (gemini-3.5, gpt-oss) plus models LEARNED from live rejections
  (localStorage `chatoss.reasoningLockedModels.v1`, written by `markReasoningLocked` in `streamCloudChat`'s
  retry). A corrective retry that lowers reasoning must send `'low'` effort, **never `false`** (cloud maps
  false → effort 'none' → a 400 that kills the recovery). The runaway-output retry in `useChat` still
  sets `false`; it survives only because of the last-resort in-request retry below. The last-resort
  in-request retry: `streamCloudChat`
  detects the rejection (`isReasoningMandatoryError`, pattern-matched on the error body), marks the model
  locked, and re-sends ONCE with no `reasoning` field so the provider default applies. Only fires when a
  reasoning field was actually sent; other 400s still surface verbatim.
- **Reasoning is ALWAYS ON for thinking-capable models — effort selector, no Fast/Thinking toggle.** Every
  chat composer (Chat, Kanban, Code, Models, Connect) shows a reasoning-effort selector
  (`src/components/EffortSelector.tsx`, shared) to the RIGHT of the model selector when the model can think.
  It picks low/medium/high/max (all valid OpenRouter `reasoning.effort` values + Ollama `think` levels) —
  never a Fast/Thinking boolean toggle. The old Fast/Thinking `mode-toggle` (ChatPanel) / `ReasoningSelector`
  (Kanban/Models/Connect) are GONE. Each engine sends the effort level as `think` (a `ThinkLevel`, never
  `false`); the `.effort-*` CSS is global (KanbanChatPane.css). Per-conversation `thinkLevel` stamps the
  choice; the fallback is the model's derived default, then the app-wide `defaultEffort` setting (Settings →
  Default effort level, default High, in `AppSettings.defaultEffort`). `KanbanChatProps.defaultReasoning`
  (boolean) is REPLACED by `defaultEffort: ThinkLevel`. Code already had an effort selector — it now falls
  back to `chat.defaultEffort` instead of `'medium'`.
- **Cloud replay must pair EVERY assistant tool_call with a tool result** — strict providers reject the whole
  request otherwise, and a stored turn can legitimately end mid-batch (user stopped at an ask_question, a
  read-only block, the edit circuit breaker). `ollamaTurnsToOpenAI` (`lib/cloudMessages.ts`) pads dangling
  calls with a "(no result — the turn ended before this tool ran)" tool message at every batch boundary and at
  the end of the history. Test: `npx tsx src/lib/cloudMessages.test.ts`.

## ⚠️ Conventions & gotchas (WKWebView bites here)

- **🔴 Chat inputs are RAW TEXT — WKWebView auto-capitalized and auto-corrected AS YOU TYPED (v1.31.6, 2026-11-17: "i try to type `gideon-service`, … it ends up looking like `Gideon-service`").** macOS WKWebView attaches the **native** text checker to every editable field, and with the defaults it applies the system's "Capitalize words automatically" + "Correct spelling automatically" to the composer's text mid-word — the hyphen closes the word, so `gideon` became `Gideon` before the message was ever sent (model ids, branch names, env keys and `ollama run …` get the same treatment). There is **no webview-level switch** (WKWebViewConfiguration exposes none, and wry has no builder option for it) — the opt-out is MARKUP: `autocorrect="off"`, `autocapitalize="none"`, `autocomplete="off"`, `spellcheck="false"` (WebKit honours `autocorrect=off` on macOS since the 2020 fix for webkit.org bug 151019, input + textarea + contenteditable; `spellcheck=false` is the belt older Safari needed, and Chromium/WebKitGTK ignore both silently). **Two layers, both required:** `PLAIN_TEXT_ENTRY_PROPS` (`lib/plainTextEntry.ts`) spread onto the five composers' `<textarea>`, and `installPlainTextEntry(document)` in `main.tsx` BEFORE the first mount — a MutationObserver that keeps tagging whatever React mounts later (popovers, modals, the Kanban card editor, Monaco/xterm hidden textareas), plus a boot sweep. **Do NOT add `autoCapitalize="sentences"` / `autoCorrect="on"` / `spellCheck={true}` to a chat input "because it is prose"** — a message carries paths, identifiers and code fences, and a silent rewrite is worse than losing the underlines. Guards: `lib/plainTextEntry.test.ts` (73 checks — the DOM logic through object doubles, then a source contract over all five composers + the boot install + the no-opt-back-in rule).

- **🔴 Composer autosize is ONE hook (`lib/autosizeTextarea.ts`) — the old `height='auto'` snippet MOVED THE TRANSCRIPT (v1.31.4, 2026-11-13: "typing in a maxed-out input pushed the reply behind it" and "the Kanban input sometimes opens maxed out").** Five composers (Code, Chat, Kanban, Models, Connect) each carried `el.style.height='auto'; el.style.height = min(scrollHeight, 200)` on `[value]`. Two bugs: **(1)** the collapse shrinks the composer for one layout, so the transcript scroller above it GROWS and the browser clamps its `scrollTop`; resizing back restores nothing, and `useStickToBottom` read the clamp as "the user scrolled up" — it released the stick and surfaced the jump button. **WKWebView/WebKitGTK have NO scroll anchoring; Chromium does, and it hides this** (it never reproduced in a Chrome preview — `scripts/e2e-composer.mjs` emulates WebKit with `overflow-anchor: none`, and both variants must pass). **(2)** It re-ran only on text change, so a measurement taken at ~0 width stuck at the 200px cap: the Kanban chat column collapses to `0px` while the pane stays mounted (persisted ⌘B state), a wrapped PLACEHOLDER counts toward `scrollHeight` (measured: 949px at 0 wide, 184px at 60), and a collapsed box reads `clientWidth` **8** (its padding), never 0. The hook: a grow-only fast path (text already overflows the box → `min(scrollHeight, cap)`, a no-op at the cap, so typing in a maxed composer touches nothing), a wrapper pinned with `min-height` around any collapse that IS needed and released only AFTER the final height is set, no measuring below `MIN_MEASURABLE_WIDTH`, an empty box capped at `EMPTY_MAX_HEIGHT` (two rows — a long placeholder may legitimately wrap), and a width `ResizeObserver` that measures only once the width has SETTLED (`SETTLE_FRAMES`; deferred a frame, because resizing the observed element inside its own callback raises "ResizeObserver loop" — and measuring mid-animation showed a one-frame 56px composer while the Kanban column opened, caught by the e2e's per-frame sampler). **Text is the exception**: a non-empty box whose text now OVERFLOWS grows at once inside the settle loop, because a settle-only observer never measured during a continuous drag and left a draft clipped for the whole drag (70 of 70 frames; the per-frame behaviour clips 1–4) — only an EMPTY box, whose wrapped placeholder is the transient, waits. `useStickToBottom` also re-pins when its viewport resizes while following (the composer growing used to slide the reply under it), and a scrollTop DECREASE that lands at the bottom is a clamp, not the user leaving (`AT_BOTTOM_EPSILON` = 1.5px: `scrollHeight`/`clientHeight` each round ±0.5, so a true bottom can read ±1). **A new composer calls `useAutosizeTextarea(textareaRef, value)` — never re-inline the snippet** (`autosizeTextarea.test.ts` scans every `.tsx` for it; the Kanban `CardEditor` is the one allowed exception). Guards: `lib/autosizeTextarea.test.ts` (56 checks; every invariant mutation-verified, including the `try/finally` pin release) and `scripts/e2e-composer.mjs` (242 checks as of v1.31.4 — A scroll, B the collapsed Kanban column with a per-frame height sampler, C/E image zoom incl. the edit box, F width re-fit, G drag-resize, D compaction, H Stop-during-summarization; every source mutation of the hook, `useStickToBottom`, the lightbox and the abort-signal threading is caught, and the true pre-fix build fails 66 of them) — run it after touching a composer, the hook, `useStickToBottom`, a Lightbox, or a pane's transcript layout, alongside `e2e-long-conversation.mjs` (115). Harness traps: the fake Ollama must answer `/api/version` with a real `{version}` (a 2xx without one is "not Ollama", so the app never loads models and vision attach is silently refused), and a mutation harness written in zsh must not rely on an unquoted `$FILES` splitting (it doesn't — the backups silently failed and the mutations leaked into the tree; use a bash script with an array and a before/after checksum).
- **Composer image thumbnails open the lightbox in ALL THREE panes (v1.31.4; golden rule 7).** Code's composer had `onOpenImage` (zoom-in cursor, "View full screen", click → the pane's `Lightbox`); Chat and Kanban rendered the same thumbnail with no handler at all, so you could not look at what you were about to send. All three now match, including the inline edit-and-resend composer. `isInEditComposerPopover` also exempts `.lightbox` — it is a sibling of the transcript, so by DOM containment it is "outside" the edit, and closing it would otherwise cancel the edit and discard the text (this was a LATENT bug in Code's own edit box too: the pre-fix build discards the edit on a backdrop click). And each Lightbox's Escape handler is CAPTURE-phase + `stopPropagation` (all three copies): the edit textarea cancels the edit on its own Escape via React's root listener, so a bubble-phase document listener let one keypress close the lightbox AND discard the edit whenever the textarea kept focus. Guards: `lib/composerImageZoom.test.ts` (39) inspects the composer's OWN JSX block (these panes pass `onOpenImage={setLightboxSrc}` to many other components, so "the file contains the prop" proves nothing), and e2e scenario E drives the real edit box (backdrop, ×, and Escape with focus forced into the textarea).
- **🔴 A LINK CLICK MUST NEVER NAVIGATE CHATOSS (v1.31.2, 2026-10-22: "I clicked a link in a Code conversation, it opened inside ChatOSS, there was no back button and I was stuck in the web page").** ChatOSS is one SPA in one webview: any `<a href="https://…">` whose default action runs REPLACES THE WHOLE UI with that website, and WKWebView has no back button. Links must open in the user's DEFAULT browser (`openExternal`). Each markdown renderer carried its own `ExternalLink` (`code/pane/markdown.tsx` + four siblings), but nothing made EVERY anchor safe. Measured against the shipped v1.31.1 bundle (`node scripts/e2e-external-links.mjs --dist=<old build>` — **13 of 43 cases fail**): a raw anchor no component owns, a click on a child of an anchor, an anchor under a parent that stops propagation, a `download` link to another site, a scheme-less/relative href (navigates the app to `tauri://localhost/example.com/x`), `mailto:` on a raw anchor, a MIDDLE click (`auxclick` — `onClick` never sees it) and `window.open` all fell through — and, found by the independent review, **every file path in a tool line (`⚙ read_file — read src/a.ts`) was a button that RELOADED THE APP**: react-markdown 9 blanks every URL scheme it does not know, `chatoss-file:///…` came out as `<a href="">`, PaneMessage's file-link handler never matched, and `href=""` reloads the current page (the e2e detects this with a window marker that must survive the click — a URL check cannot see a same-URL reload). (Plain markdown links, bare URLs, autolinks and Cmd/Shift-click all already worked — **the exact link the owner clicked was NOT identified**, so the fix closes the whole class instead of one path.) **Four layers:** (1) `lib/externalLinks.ts` — ONE `classifyHref` decision (external → default browser; inert = relative/empty/`file:` href → cancelled, nothing opened; native = `#hash`, `chatoss-file:`, `blob:`/`data:` downloads, custom schemes) behind `installExternalLinkGuard`, installed by `main.tsx` BEFORE React mounts inside a try/catch: a capture-phase listener for `click` AND `auxclick` (button 1 only — a right click also fires auxclick) plus a `window.open` that routes the same way (**`window.open` / `target=_blank` silently did NOTHING on all three OSes** — wry registers no new-window handler: WKWebView returns nil, WebView2 `SetHandled(true)`, WebKitGTK has no `create` handler). It calls `preventDefault` and NEVER `stopPropagation` — except for `target=_blank` links: **tauri-plugin-shell injects its OWN `<body>` click listener (`init-iife.js`) that opens every `_blank` http(s)/mailto/tel link and ignores `defaultPrevented`**, so the guard stops propagation for those or the page opens in two tabs (the e2e emulates that script verbatim) — which also means a future React `onClick` on a `target="_blank"` anchor will NOT run (none exists today; react-markdown's sanitiser drops `target`). `openExternal` (desktop.ts) drops a duplicate open of the same URL for 800ms (URL-normalised) so a markdown link — guard first, the renderer's own onClick second — is one tab. A `download` link is left alone unless it points at ANOTHER SITE (browsers ignore `download` cross-origin: the click navigates). A scheme-less host is a website only with `www.`, or on a short web-TLD list WITH a path or port (`example.com/x`, `chatoss.ai/account`), or — alone — on `.com`/`.net`/`.io`/`.dev` (`github.com`), the four TLDs that are practically never a file extension; `README.md` / `todo.org` / `logo.ai` / `docs.python.org` / `ChatOSS.app/Contents/Info.plist` (`.md`/`.org`/`.ai`/`.app` are real TLDs) stay inert (guessing wrong would open a stranger's website). (2) `lib/appBridgeProxy.js` — the same rule inside every sandboxed `.aip` app frame (an installed app's or a Create preview's plain link used to load the website INTO THE FRAME: the app is gone, no way back): an absolute http(s)/mailto link is routed through the capability-gated `openExternal.open` (needs the `openExternal` capability + allowlist; otherwise the click does nothing and the console says why). It listens on `window` in the **CAPTURE phase** — 🔴 a bubble-phase guard was tried and reproduced as a regression: a `stopPropagation()` anywhere on a link's path (the link's own onclick, a card around it, a React-17-style root listener — "a link inside a clickable card" is a very common generated-app pattern) hides the click from it and the frame navigates away (the e2e has all three). An app that opens the URL itself is not opened twice (`call()` drops a duplicate `openExternal.open` of one URL within 800ms — and FORGETS a rejected one, so a retry after a denial reaches the host instead of turning into a silent success); an app that wants to take a link over (its own confirm modal, `webview.open`) marks the link or a container `data-chatoss-link="app"` and the guard leaves it entirely alone (documented in `aiGuide.ts`); a link whose `target` names one of the app's own `<iframe name>`/`<frame>`/`<object>` keeps loading into it (looked up through the DOM — `window.frames[name]` also matches element ids and globals); relative links, `#hash`, blob:/data: downloads and other schemes are untouched. (3) `code/pane/fileLinkUrl.ts` — `urlTransform={keepFileLinks}` on both `<ReactMarkdown>` elements in PaneMessage lets `chatoss-file:///` through (everything else keeps react-markdown's sanitising) so a tool line's file path opens in the editor. **Any new link scheme you render through react-markdown needs the same.** (4) `src-tauri/src/nav_guard.rs` — the NATIVE net: a plugin on `on_page_load` whose whole policy is the pure `decide(is_shell, event, url)` (unit-tested for every event; the closure only acts on the answer): when a shell window's (`is_shell_window_label`: main, main-N, main-app-N) MAIN FRAME commits a public http(s) page it opens it in the default browser (a `file:` page — a file dropped on the window — is only sent back, never opened) and `navigate`s the window back to the app page it last finished (3 recoveries per 10s then it gives up — never a loop; hosts `localhost`/`*.localhost`/loopback and every non-http scheme are never "public", so `tauri://`, `http(s)://tauri.localhost` and the dev server can't match; logs carry `scheme://host` only — a URL can carry a token). **Why `on_page_load` and NOT `on_navigation`:** wry's navigation handler receives only the URL — and WKWebView reports SUB-frame navigations to it — so cancelling external hosts there would blank every iframe that legitimately embeds a website (an `.aip` app may; so may the Create preview). `on_page_load` is main-frame only. **Verified in a REAL WKWebView, not Chromium:** a throwaway mini Tauri app (scratch crate, never committed) running the real `nav_guard.rs` with only the browser-launch stubbed navigated its main frame to `http://nav.localtest.me:47911/external` (`*.localtest.me` resolves to 127.0.0.1 — a PUBLIC hostname that stays on loopback, the way to test "external" without leaving the machine): the hook fired at once and the app page loaded again ~90ms later. **The `file:` branch is unit-tested only** — WKWebView refuses a programmatic `navigate(file://…)`, so only a REAL file drop onto the window can exercise it (try it after touching nav_guard.rs). **Rules for new code:** never render a bare `<a href>` and rely on the browser's default action; never assign `window.location` / call `location.assign` to an external URL; a new window type that runs the ChatOSS frontend must keep a `main-` label so it is covered. Pinned by `externalLinks.test.ts`, `externalLinksGuards.test.ts` (wiring, matched against comment-stripped source), `appBridgeProxy.test.ts`, `fileLinkUrl.test.ts`, `cargo test nav_guard_tests`, and the e2e (43 checks incl. a REAL sandboxed iframe running the real proxy; mutation-checked — no install → the raw-anchor cases fail; no duplicate filter → every markdown link reads two opens; no stopPropagation on `_blank` → two opens). **Known and left:** OSC 8 terminal hyperlinks still do nothing (xterm's default handler is `confirm()` + `window.open()`, both dead in WKWebView) — enabling them needs a confirmation UI that shows the REAL URL, because the link text is spoofable by whatever the terminal prints; a URL or file DROPPED on the window still takes the browser's default action (WKWebView loads it into the main frame — only the native net recovers it, a global `dragover`/`drop` guard would change cursor feedback everywhere); `<area href>`, `<form action=https://…>`, SVG `xlink:href`-only anchors and a detached `a.click()` are not seen by the page guard (none exist in the markup; the native net recovers them); `tel:` and IPv6-literal URLs fail the shell plugin's scope regex (a silent no-op); the Drive section's markdown preview renders `<ReactMarkdown>` without the link components (the page guard covers it); and the Monaco editor loads from jsDelivr at runtime (`@monaco-editor/react`'s default — it fails offline; not this change's business).
- **🔴 A web-view RESTART is not a relaunch — and the OS does it to us silently (v1.29.1, 2026-10: "three agents stopped and it switched me to a new project", and "Code turned into Kanban").** On macOS a window's web content is a SEPARATE process the OS can kill (memory pressure) or that can crash; Tauri's default reaction (`tauri-runtime-wry`) is a bare `webview.reload()` with ONE `log::debug!` line. Everything JavaScript-side dies at that instant — every running turn, every orchestrator parked waiting on its sub-agents (the auto-resume is in memory) — and the page boots again. Before the fix it booted like a FRESH LAUNCH with other windows open: section from `chatoss.section.v1` (ONE key every window writes — last writer wins, i.e. the other window's) and active chat = newest `updated_at` across ALL projects (a sub-agent's, in another repo), and the open project follows the active chat. The durable `window-state.json` could not help: it is written at quit, read once at launch and cleared 20s later. **The fix, three parts:** (1) `src-tauri/src/webview_restart.rs` installs OUR `on_web_content_process_terminate` hook (macOS; it REPLACES Tauri's default, so it must `reload()` itself) that records the restart per window; each window reports its running/parked chats (`set_window_runs`) so the record says what died; the reloaded page asks `take_webview_restart` once and shows a "ChatOSS reloaded this window" notice listing the interrupted chats (`lib/webviewRestart.ts`). (2) `read_window_context` (main.rs) returns the window's last `set_window_context` push from the SAME process-wide buffer the quit save reads; the restore effect in `App.tsx` reads it FIRST (`live ?? durable`) so a reload lands on the same section/chat/project/view. (3) The context push is GATED on `codeViewRestoreSettled` — an ungated boot-time push of defaults would overwrite the buffer before it is read. **Do not add a second `setWindowContext` caller, and do not read the shared section key before the live context.** A restart still KILLS every running turn (they are gone), but a PARKED ORCHESTRATOR is no longer stranded by it: its durable `subagentWait` record lets the reloaded engine continue the interrupted sub-agents (or, after a relaunch, offer a Resume card) — see "🔴 A parked orchestrator survives a web-view restart / relaunch" in the Code section. Any other chat that was mid-answer is still lost: the notice tells the user to message it. Pinned by `src/code/viewSwitchGuards.test.ts` (source guards, each mutation-checked), `lib/webviewRestart.test.ts`, and the `cargo test webview_restart` unit tests. Diagnose a real one with `log show --last 1h --predicate 'process == "chat-oss"' | grep "web content process"` (the hook's `eprintln!` line) or Console.app for the WebContent jetsam event.
- **🔴 A background merge must never move the user (v1.29.1).** `mergeWorktree` hands a conflict to a Merge agent in a NEW conversation and — unless `{ background: true }` — ACTIVATES it; in Code the open project follows the active chat and the new conversation is rooted in the merging chat's own project. The engine's auto-merge once passed the flag and a later merge dropped it, so three sub-agents in three repos (carrying the user's uncommitted edits → conflicts) pulled the user out of their orchestrator session into another project. Both engine auto-merge sites pass `{ background: true }`; the `merge_worktree` TOOL decides through `turn/mergeFocus.ts` (`mergeStaysInBackground`: a sub-agent, or a chat the user is not looking at, stays in the background). A user-initiated merge (the Merge button) still follows them. Pinned by `viewSwitchGuards.test.ts` + `turn/mergeFocus.test.ts`. Any NEW code that calls `setActiveConversationId` / `openProject` / switches section from a background event is this same bug.
- **🔴 React hooks must run on EVERY render — a hook below an early `return` BRICKS the packaged app (v0.5.3, 2026-07-17).** BranchPicker had a `useMemo` below its `if (hidden || !projectRoot) return null` guard; opening any NON-git folder flipped `hidden` mid-mount → "Rendered fewer hooks than expected" → React unmounted the entire tree → black window (dark-mode body). Because the open project + section persist to localStorage, **every relaunch re-crashed before first paint** — the user's Mac was unusable until reinstall. Three more latent cases sat in CodeChatPane's `PaneMessage` (memos below the user-message early return). Rules: (1) hooks above ALL early returns, always; (2) sweep after UI work: `eslint` with only `react-hooks/rules-of-hooks` over `src/**/*.{ts,tsx}` must be CLEAN (one-off config is fine — plugin: eslint-plugin-react-hooks, parser: @typescript-eslint/parser); (3) **`RootErrorBoundary` (src/RootErrorBoundary.tsx, mounted in main.tsx) is the last line of defense** — any render crash shows a light-mode recovery screen (Reload / Reset view & reload; the reset clears ONLY the volatile view keys in `VIEW_STATE_KEYS` — section, Code's open project + fullscreen flag, the Code|Create|Remix tab, the Remix workspace + active remix — never chats/boards/settings). Keep it dependency-free (inline styles, no App.css), keep its key list in sync if those keys ever change, and never remove it. Field note: WebView localStorage lives at `~/Library/WebKit/com.chatoss.desktop/` — deleting that folder un-bricks a poisoned install without touching chats (SQLite in `~/Library/Application Support/com.chatoss.desktop`).
- **HTML5 file drag-drop needs `preventDefault()` on BOTH `dragenter` AND `dragover`.** Chrome tolerates a missing `dragenter` cancel; **WKWebView does not** — the drop silently never fires. A browser test can pass while the packaged app does nothing. (Pattern: see the drag handlers in `ChatPanel.tsx` and `KanbanChatPane.tsx`.)
- **`dragDropEnabled: false`** in `src-tauri/tauri.conf.json` — required so native file drops pass through to the webview as HTML5 events (otherwise Tauri swallows them).
- **Window dragging** uses `data-tauri-drag-region` on an element. Every chrome region that should move the window needs it (library aside, board topbar, chat-pane top strip, chat topbar). Don't put it on a whole scroll/text area — it hijacks text selection; use a dedicated strip.
- **A fixed "96px from bottom" scroll threshold looks right and isn't — it races the streaming re-renders.** All three transcripts (and each pane's Thinking body) auto-stick to the bottom while streaming, releasing when the user scrolls up. The old per-pane check compared `scrollHeight - scrollTop - clientHeight` to 96px on the `'scroll'` event: a *gentle* scroll-up moves `scrollTop` only a few px per tick, so the very next streamed-token re-render's forced `scrollTop = scrollHeight` (still armed — the small move hadn't cleared 96px yet) snapped it right back, and the user had to scroll far/fast enough to clear the threshold in one tick before the next re-render undid it ("have to firmly scroll up to escape"). Fix (`lib/useStickToBottom.ts`, shared by all three panes' transcripts): compare against the position the hook **itself** last set (`lastScrollTop`), not a fixed distance — ANY upward movement from there is unambiguous user intent and releases the stick immediately, on the first tick, regardless of size. Re-engages once back within 24px of the true bottom. Don't reintroduce a distance-threshold check on the raw scroll event; it reproduces this exact bug.
- **⌘-key shortcuts need a NATIVE menu accelerator — a JS `window` keydown listener is NOT reliable in the packaged app.** macOS routes ⌘+key through the menu/responder chain, and WKWebView frequently never delivers the `keydown` to JS (it works in the Vite/Chrome preview, so a synthetic-event test passes while the real app does nothing — don't trust that). Pattern: add the item to the native menu in `src-tauri/src/main.rs` (`Menu::default(handle)` + a `SubmenuBuilder` with `.accelerator("CmdOrCtrl+B")`), emit a Tauri event in `on_menu_event`, and `listen()` for it on the frontend. ⌘B (toggle sidebar) does exactly this — App.tsx toggles the Chat sidebar, KanbanSection.tsx the project library; the JS keydown handlers are kept but gated to `!hasDesktopBridge()` (browser only) so the packaged app never double-toggles. **⌘N (new chat) follows the same pattern** — `main.rs` File → "New Chat" emits `new-chat`, App.tsx routes it by section (Code → new chat in the open project); JS keydown is browser-only. **⌘J (Code-only, toggle terminal) too** — `main.rs` View → "Toggle Terminal" emits `toggle-terminal`; `CodeSection.tsx`'s listener opens the right drawer on the terminal view if it isn't already the visible one, else closes the drawer (mirrors VS Code's integrated-terminal toggle). 🔴 **The frontend listener MUST be capture-phase** (`window.addEventListener('keydown', onKeyDown, true)`): the drawer focuses the terminal when it opens, and xterm cancels every keydown it doesn't act on — ⌘J included — so a BUBBLE-phase window listener never ran, and ⌘J opened the panel but could never close it (owner report, 2026-10). The same handler owns ⇧⌘D (Changes) and ⇧⌘F (Files), which also have native menu items, and one guarded `shortcutOnce` folds a double delivery (menu + keydown) into a single toggle. The listener lives only in `CodeSection.tsx`, so the event is naturally a no-op while Chat/Kanban is on screen (that component isn't mounted).
- **`"Load failed"`** in an error = WKWebView's message for a fetch that dropped/aborted at the network layer (often mid-stream). It does **not** mean Ollama is down — see `StreamInterruptedError`.
- **The composer's control row must stay overlap-proof.** `.composer-row` is space-between with TWO clusters; if both are unshrinkable (`flex: 0 0 auto`) they overlap each other the moment content outgrows a narrow pane (bit us when the globe button landed — model pill rendered on top of the effort selector in all sections). The fix that must not regress: `.composer-actions` is shrinkable (`flex: 0 1 auto; min-width: 0; margin-left: auto`) so the model name ellipsizes first, and `.composer-row` has `flex-wrap: wrap` as the safety valve (the actions cluster drops to its own right-aligned line at extreme widths). Don't re-add `flex-wrap: nowrap` overrides (KanbanChatPane.css used to) and don't make `.composer-actions` rigid again. Kanban's pane min/default width (KanbanSection.tsx `MIN_CHAT_PANE`/`DEFAULT_CHAT_PANE` = 440/460) is sized so the full row — +, globe, effort, model, send — fits on one line.
- **MLX vision may not work — but we send images anyway.** Ollama's `-mlx` model builds can't reliably process images even when they report the `vision` capability (a reported Ollama bug). The app does NOT block image attach for MLX — instead it shows a warning note (`MLX_IMAGE_WARNING` in `lib/history.ts`: "MLX models may not process images according to Ollama bug reports. Non-MLX models process images.") in every chat composer (Chat, Kanban, Code, Create) and still sends the pixels, because Ollama may fix this in the future. The engines (`turnVisionSupported` in App.tsx + the five `use*Chat` engines) no longer strip images for MLX models — they only strip for genuinely text-only (non-vision-capable) models. `isMlxModel` in `ollama.ts` is still used by the panes to decide whether to show the warning note (and by ModelSelector to hide the vision badge), but it no longer gates vision off.
- **Capabilities gate features.** A model must report `tools` to get the agent toolset, `vision` for images, `thinking` for the reasoning toggle. Read them from the model info; don't assume.
- **`/api/tags` under-reports capabilities — `/api/show` is authoritative.** The capabilities array from `/api/tags` (cheap model list) can omit ones the model really has (e.g. `gemma4:31b` lacks `vision` in tags but reports it via `/api/show`). So `listModels()` is overlaid by `enrichModels()` in `ollama.ts`, which runs one cached `/api/show` per model (`getModelInfo`) for the real capabilities **and** context window. Route every model-list refresh through App.tsx's `loadModels()` so the overlay always applies; never trust raw `/api/tags` caps for feature gating. The per-model context window (`contextLength`) shown in the picker also comes from here — it is the model's real trained window (e.g. gemma4:12b = 262144 = "256K"), not a hardcoded value.
- **Two exec paths, two shells — `search` must not depend on an unguaranteed binary.** `run_command` (the agent's shell, `agent_exec` in `pty.rs`) runs via the **user's login shell** (`$SHELL -lc`, `/bin/zsh` fallback — same resolution as the interactive PTY). It used to be **`sh -lc`**, which reads `~/.profile` but NOT `~/.zprofile` — on default macOS (zsh) setups every PATH/env export the user's own terminal sees was missing from agent commands (node version managers, JAVA_HOME, …). **`agent_exec` and `pty_spawn` also inject a JAVA_HOME fallback** (`fallback_java_home` in `pty.rs`, cached per process) when the environment has none: system default via `/usr/libexec/java_home`, else Android Studio's bundled JBR — GUI apps inherit no JAVA_HOME and most users never export one, so the agent's `./gradlew` died with "Unable to locate a Java Runtime" while the same build worked in Android Studio (fixed 2026-07-03; a profile that does export JAVA_HOME overrides the injection). But `exec_command` (`main.rs`, used by `search`, Ollama/system probes) runs via **`sh -c`** (NON-login → macOS's minimal GUI PATH: `/usr/bin:/bin:…`). So a Homebrew `rg` in `/opt/homebrew/bin` is invisible to `search` (the same minimal-PATH problem `git_bin` works around). The original `search` command (`rg … | head || grep … | head`) then **silently returned "no matches" for every query**: piping `rg` to `head` made that branch exit 0 even when `rg` was missing (its error eaten by `2>/dev/null`), so the `|| grep` fallback never ran. The agent concluded code "doesn't exist" when it did. Fix in `codeTools.ts`: prepend the common bin dirs to PATH, gate on `command -v rg` so the grep fallback genuinely runs, and give grep `--exclude-dir` for vendor/build folders (ripgrep gets that free from `.gitignore`). **Lesson (from Codex, which uses the `ignore` crate's `WalkBuilder` — no external binary): search must degrade gracefully, never hard-depend on `rg` being on PATH.** Related (fixed 2026-07-15): `exec_command` sets the search dir as the child's **cwd**, and when the model passed a `path` that doesn't exist in this project (e.g. `lib`, a folder that only exists in a sibling repo), the SPAWN itself failed with `Error: search failed: Failed to execute command: No such file or directory (os error 2)` — unactionable, so models retried in circles. `search` now probes the directory (`list_directory`) before spawning and returns `Error: search path "…" is not a directory in <project> — use list_dir…` instead. Same principle as the turn-phase lesson: **every error a model can receive must name the cause and the recovery action.** **Bounded since v1.28.8:** `exec_command` takes an optional `timeout_ms` — on expiry Rust kills the command's whole process group (run_cmd_bounded) and the result carries `timed_out: true` (exit_code -1). `search` passes `SEARCH_EXEC_TIMEOUT_MS` (2 min) and turns that into an actionable Error, because a sweep CAN wedge forever: `grep -r` blocks in open/read when the tree contains a FIFO (reproduced 2026-09-30), and before the bound the call simply never resolved — no timeout, no error, the turn died silently. Any other `exec_command` caller that must not hang can opt in the same way.
- **The Code and Chat agents have NO tool-round COUNT cap** — removed (Code was 30, before that 8; Chat was 8) because a real turn calls as many tools as it needs and any fixed count cut work off mid-task. The loops now end only when the model stops calling tools or the user Stops. (Code's old **turn-level stall guard** — `STALL_TIMEOUT_MS` ~15 min with no forward progress → `askUser(STALL_QUESTION)` "I've been working for a while without making clear progress" — was REMOVED: users can legitimately work for hours and the nudge should never show. The per-round `guardThinking` (90–120s) still bounds short thinking stalls.) Principle (user's): **don't cap tool-call COUNT.** The Code auto-runner ("Work through board") now re-primes when the model stops (up to `MAX_BOARD_CONTINUATIONS`) instead of at a round cap. **The Kanban engine (`useKanbanChat.ts`) deliberately keeps `MAX_TOOL_ROUNDS = 8`** — board edits are bounded and `plan_board` does bulk builds in one call, so the "cut off mid-task" pain was Code/Chat/Auto-only; revisit if board turns start truncating.
- **🔴 Persistence: SQLite (`~/Library/Application Support/com.chatoss.desktop/chatoss.db`) is the durable authority for ALL content, loaded lazily and written incrementally. The localStorage-quota era is OVER — content never touches localStorage on desktop anymore.** Built 2026-07-02 to scale to 1GB+ of conversation data (customers are developers with giant repos). The two scaling walls it removes: the old model **re-wrote the entire store on every save** (JSON files + localStorage — at 1GB that freezes the app on every streamed token) and **loaded every conversation into memory at startup** (1GB of RAM). Verified against a synthetic 381MB store: sub-second startup, ~112MB RSS, 12ms quit flush. History for context: WebKit caps localStorage at ~5MB/origin and `setItem` then throws `QuotaExceededError`, which content writers silently swallowed — the repeated 2026-07-02 data-loss bug. That ceiling is now irrelevant: only small settings/UI keys live in localStorage.
  - **Schema (`src-tauri/src/db.rs`):** one `items` table keyed `(domain, id)` — domains `chat` / `chat_folders` / `kanban_boards` / `kanban_folders` / `kanban_chats` / `code_chats` / `scoped_data` — with `updated_at`, `meta` (the item JSON **minus `messages`, plus `messageCount`**), and `data` (the full item JSON). `meta` sits BEFORE `data` on purpose: SQLite reads row columns in order, so listing metas never walks a big transcript's overflow pages. A `kv` table holds the `content_migrated` flag. WAL mode + `synchronous=NORMAL`; all access serializes through one `Mutex<Connection>`. Rust derives `meta`/`updated_at` from `data` on every write and **strips the frontend's runtime flags (`messagesLoaded`/`messageCount`) so they can never be persisted**. Commands: `db_list` (metas, newest first) / `db_get` / `db_get_all` / `db_upsert` / `db_patch_meta` / `db_delete` / `db_bulk_upsert` (one transaction) / `db_search` (LIKE scan) / `db_get_flag` / `db_set_flag`, wrapped in `desktop.ts`, orchestrated by **`lib/db.ts`**. `cargo test` covers the invariants (meta never contains messages; patch preserves them; bulk is idempotent; search escapes wildcards). **Blob offload (`blobs/<sha256>`, RC-1):** a message payload, a `scoped_data` value, or a Kanban card attachment data URL past `BLOB_THRESHOLD_BYTES` (256KB) is content-addressed to `blobs/<sha256>` and the row stores a `{"__chatoss_blob":"<sha>"}` pointer; reads resolve transparently (the Kanban store preloads boards via `db_get_all`, so attachment pointers are resolved in Rust before the board reaches the UI). A boot migration offloads existing oversized messages / scoped_data values / inline attachments. **Terminal output is disk-backed per session** (`blobs/terminal-<session-id>`, newest ~128 chunks / ~1MB; a `terminal_output_files` row tracks the size) — `terminal_output_append` appends to the file, `terminal_output_get` reassembles it, and a boot migration moves existing chunk rows to disk; `terminal_session_delete` and the reaper clean up the file.
  - **🔴 Lazy loading — sidebar STUBS, and the invariants that keep them safe.** `initContentStore()` (awaited in `main.tsx` before render) preloads each conversation domain as stubs — `{...meta, messages: [], messagesLoaded: false}` — and reads only the TAIL of the newest one (each section's default-active chat; see "🔴 Opening a long chat" below — boot no longer hydrates it, because that read sat before first render), and preloads boards + folders IN FULL (`db_get_all`; boards must be fully in memory because the Kanban tool executor deep-clones `kanban.boards` synchronously). Stores read the preload cache synchronously in their `useState` initializers (`getPreloadedContent`). Opening a conversation hydrates it (`ensureLoaded` → `loadFullItem`, driven by `openConversation` — an effect on `activeConversationId` in the ONE `useChat` engine every surface runs — which reads the display-only tail first). **The stub invariants — regressing any of these loses data or hides conversations:** (1) a stub must NEVER be upserted whole (its empty `messages` would wipe the stored transcript) — the domain saver routes dirty stubs through **`db_patch_meta`**, which merges sidebar-level fields (rename/pin/folder/unread) into the row without touching `messages`; (2) every `runTurn` caller must build history from **loaded** messages — `send`/`editMessage`/`startBoardRun` `await ensureLoaded(id)` because runTurn REPLACES `messages` with `history + new turn`; (3) every `messages.length === 0`-means-empty check must treat `messagesLoaded === false` as NOT empty — the prune-empty-chats effects, the "reuse the blank active chat" paths in all three newChat flows, and the sidebar "started chats" filters (App.tsx / CodeSidebar / KanbanLibrarySidebar use `messageCount` for stubs). If you add a new consumer of `conversation.messages` that can see a non-active conversation, handle stubs.
  - **Writes are per-row dirty diffs (`lib/db.ts` savers via `lib/useDbPersist.ts`).** React preserves untouched conversation objects by reference, so the saver diffs the array against a per-domain baseline Map by identity: changed refs → `db_upsert` (or `db_patch_meta` for stubs), vanished ids → `db_delete`. NEVER a whole-store write. Same streaming policy as before: coalesced ~1/sec while any turn streams (`anyRunning`), immediate the moment none is — a crash mid-stream loses at most the in-progress partial message, never a completed turn. Commits are **chained per domain** so two async invokes can't land out of order (a stale upsert must not beat a newer one). Browser preview (no Tauri bridge) falls back to whole-array localStorage writes through the same throttle. Do NOT reintroduce a bare `useEffect(() => save(conversations), [conversations])`.
  - **🔴 One-time migration (JSON backups → SQLite), gated on the `content_migrated` kv flag — additive and reversible.** On first launch with no flag: merge the legacy localStorage content keys + the App Support `Backups/*.json` per id, **richest wins** (`mergeById`: more messages > more content > newer `updatedAt`) → `db_bulk_upsert` → verify row counts → freeze the sources as `Backups/pre-sqlite-<date>-<file>` (originals left untouched, so **rolling back to a pre-SQLite build just works** — it reads `Backups/*.json` as before) → set the flag → clear the legacy localStorage content keys (frees the blown quota). Crash-safe: the flag is written LAST, and a re-run only overwrites a row when the source copy is RICHER than the row's meta (so post-migration edits survive a retry). The Documents backups are read **only** when App Support has nothing AND legacy localStorage content proves a pre-App-Support-era install — a **fresh install must never touch Documents** (`read_app_data` creates `~/Documents/ChatOSS` → the TCC prompt this migration exists to eliminate; verified: fresh-home launch creates no Documents folder). Deleting a corrupt `chatoss.db` re-arms the migration (the flag lives in the db), which re-imports the frozen JSON. If migration/preload fails, `initContentStore` falls back to loading the legacy sources in memory (fully loaded, savers still active) and retries migration next launch.
  - **The automatic Documents backup is GONE (user decision, 2026-07-02)** — no `~/Documents/ChatOSS/Backups` mirror, no `backupToDocuments` Settings toggle, no reconcile, no Documents permission prompt on launch, ever. `lib/appData.ts`, `useBackupPersist`, and `useStreamingPersist` were deleted with it. The Rust `*_app_data` commands remain for the migration's legacy fallback + File→Export/Import dialogs. Pre-migration JSON snapshots stay frozen in App Support (and the one-off `~/Documents/ChatOSS-pre-sqlite-backup-*` made before the migration shipped). **Export is the user-facing backup now:** `File → Export ChatOSS Data…` writes one JSON bundle (same `{app, version, domains: {'chat.json': …}}` format as ever, so old exports import cleanly) built from SQLite via `db_get_all` (`lib/exportBundle.ts` — **async**; in-memory state is stubs and deliberately NOT the export source). `File → Import…` merges additively by id via `db_bulk_upsert` (existing items never overwritten; re-import is a no-op), **awaits** the writes, then reloads — durable before the page goes away, so the old "localStorage write + reload = import vanished" WKWebView bug can't recur (the general lesson stands: a localStorage write followed immediately by `window.location.reload()` is NOT durable in WKWebView).
  - **Chat sidebar search reaches into SQLite.** Unloaded conversations have no messages in memory, so App.tsx folds `db_search(domain, query)` hit-ids (debounced 150ms) into the filter alongside title matches and in-memory content matches for loaded chats. Known limitation: the LIKE scan matches against the raw stored JSON, so a query containing `"`/`\`/newlines can miss (JSON escaping); fine into the hundreds of MB — the upgrade path if it ever feels slow at 1GB+ is an FTS5 index.
  - **🔴 Quit paths: macOS ⌘Q does NOT fire `CloseRequested` — it must go through the quit-flush handshake.** Discovery that mattered: muda's predefined Quit menu item maps to the native `terminate:` selector and **tao has no `applicationShouldTerminate` handler**, so ⌘Q used to tear the process down without the Tauri event loop ever seeing it. The fix (`main.rs`): (1) the predefined Quit item is **replaced by a custom `"quit"` item** (same ⌘Q accelerator, verified single Quit entry via the `[chatoss] app menu items:` startup log) whose menu event runs `flush_before_quit`; (2) `CloseRequested` (red button) `prevent_close()`es, flushes, then `destroy()`s; (3) `RunEvent::ExitRequested` (any other loop-visible exit) `prevent_exit()`s, flushes, then exits. The handshake: emit `"app-will-quit"` → App.tsx fires every throttled saver synchronously (`flushAllPendingSaves`), **awaits the SQLite upserts settling (`flushDbWrites`)**, invokes `quit_flush_done` → Rust (waiting on a **background** thread, ack timeout 1.5s so a dead webview can't wedge the quit) sleeps ~250ms grace, kills PTYs, and proceeds. `QuitState { acked, ready, started }` dedupes concurrent quit paths. Test hook: `CHATOSS_TEST_QUIT_MS=<ms>` quits through the same handshake after a delay — used with a fake `$HOME` to verify migration + restart cycles in the packaged app.
  - **Still-unprotected quit paths (accepted, bounded):** Dock right-click → Quit, AppleScript `quit`, logout/shutdown (all native `terminate:`, uninterceptable without patching the ObjC delegate) and `SIGKILL`. Worst case: the last ≤1s of a mid-stream reply (the saver throttle window) — and SQLite's WAL means a killed process never corrupts the db. Deploy tooling should still prefer quitting when the app is idle.
  - **History note:** two earlier persistence models are referenced throughout git history — (1) localStorage-primary with JSON-file backups under Documents + App Support and a startup `reconcileBackups()` merge (`lib/appData.ts`, `contentCache`, `backupJson`, `useBackupPersist`, `useStreamingPersist`; the "richest-wins merge", "bounded-staleness throttle", and "two backup locations" lessons all date from it), and (2) before that, plain localStorage as the source of truth. Both are gone; their durable lessons (quit handshake, streaming throttle boundary, richest-wins comparisons) are baked into the SQLite layer above.
- **🔴 Opening a long chat (RELEASED as v1.31.0, 2026-10-21; the review-#2 fixes below in v1.31.1, 2026-10-22) — the tail first, a rendering window, and a saver that does not re-upload what it just read.** A 600-message / 22MB Code chat took **~4.1s to appear with the whole window frozen for ~3.7s** (measured in a PRODUCTION bundle, headless Chromium, synthetic chat shaped like a real one: `scripts/e2e-long-conversation.mjs` builds it). **Where the time actually went:** reading the rows + `JSON.parse` was ~0.25s; **mounting all 300 turns was the rest** — react-markdown parsing (≈half of a CPU profile) plus the forced layout the mount triggers (21,755 DOM nodes; `useFlipReorder` shows up in the profile only because the sidebar measures rows in the same commit as a huge DOM). The owner's instinct ("so much text loaded from the db") was the smaller half — **profile before designing**. After: first turn on screen at **~250ms**, longest main-thread block **~96ms**, 7 turns / 1,157 nodes mounted. Four parts, each guarded:
  - **A display-only TAIL (`db_get_tail` → `lib/tailPreview.ts` → `useChat`'s `tailPreviews`).** Rust reads the newest ≤16 messages / ≤1MB newest-first (stops early; always includes the newest row; blob pointers resolved) and **snaps back to a `user` row** (≤24 extra rows) so the preview groups into the same turns the full transcript will. The engine's open effect (`openConversation`) reads the tail FIRST (one connection behind one lock — the other order would make the "instant" paint wait for the big read; raced against a 1.5s timeout so a slow tail can never stall the transcript), puts it in `tailPreviews`, and THEN runs the unchanged full `ensureLoaded`. **🔴 The tail is NEVER the conversation:** it is not in `conversation.messages` (a stub stays `messages: []` / `messagesLoaded: false`, so every stub invariant above is exactly what it was), is not persisted, is not priced by the gauge, and is not what a request is built from — `send`/`editMessage`/compaction still `await ensureLoaded(...)` and see ALL of it. Panes receive it as `engine.activeTailPreview`, ONLY while the chat is a stub, and may only PAINT it. Boot reads each domain's newest tail concurrently (`preloadDomains`) instead of hydrating the newest chat before first render (that read used to leave the window blank for seconds on launch). **`App.tsx` must NOT hydrate on its own:** it used to carry a second effect calling `chatEngine.ensureConversationLoaded(activeId)` — a pre-unification leftover that read every opened Chat conversation TWICE at once and would now queue a full read on the db's one lock ahead of the tail; the engine's `openConversation` is the only opener (guarded). The preview is sanitised with `stripRunState` (a dead approval card must not paint), marked inert (`.transcript-preview` → `pointer-events:none`: the engine cannot act on a message it has not loaded), and **Copy chat is disabled until the real transcript lands**. A stub with `messageCount === 0` is a genuinely empty chat; any other stub is "history pending", never the welcome screen.
  - **A rendering WINDOW over the transcript (`lib/transcriptWindow.ts` + `useTranscriptWindow`).** Chat/Code mount the last turns up to ~30k characters of rendered text (min 3, max 24 turns); Kanban (flat messages) the same by message. Scrolling within 1,600px of the top mounts another step, a frame later (never a synchronous loop); **manual scroll anchoring**: before a step it notes where the FIRST mounted unit sits in the scroller's content (every pane stamps its unit roots with `data-unit-key` — `UNIT_KEY_ATTR`, guarded), and after the step commits it moves `scrollTop` by exactly how far that unit was pushed down — the height mounted above the user and nothing else (a reply streaming in below must not skew it; "keep the distance from the bottom" is only the fallback when the marker is missing). It only sets `scrollTop` when the browser has not already landed there (Chromium anchors natively, **WebKit/WKWebView never does** — verified with native anchoring switched off: `--no-native-anchor`, ≤1px drift). A pane with height 0 never unrolls history (every engine's pane can be hidden). The window is pinned to the KEY of its first unit (not an index), so streaming appends and regrouping don't move it, and the preview→full swap changes nothing on screen. **Rendering only** — `useTranscriptWindow` imports nothing but React and the arithmetic (guarded). Tradeoff: text in unmounted turns is not findable until it has mounted. `useStickToBottom` now takes the conversation id as `resetKey`, so a chat always opens at its end.
  - **A chat that was just READ is not written straight back — and its unsaved META still is.** The saver diffs against the last object it persisted — for a stub, the stub itself — so the first save after hydration saw "600 new messages" and **re-uploaded the entire transcript** (a 20MB `JSON.stringify` on the main thread, a 20MB invoke, a re-parse and row-by-row compare in Rust) every time a long chat was opened, and would have done so on every launch once boot stopped hydrating. `ensureLoaded` records exactly what it read (inside the setState updater, by the call whose hydration is applied) and a LAYOUT effect (it must run before the saver's passive effect of the same commit) calls `rebaseHydratedEntry` — only when the conversation in state still holds precisely those messages (same objects, same order). 🔴 **The baseline is "what is on disk": the META AS LAST PERSISTED + the messages just read — NOT the hydrated object itself.** A first version baselined on the hydrated object and silently dropped any meta the stub had accumulated while the saver was throttled (another chat streaming): an unread dot cleared, a rename, a pin, `lastClickedAt` — "already saved" in the baseline, never written (found by the independent review; `hydrateBaseline.test.ts` + the e2e `meta` scenario). When the meta moved, the next diff finds no message rows changed and writes only the meta.
  - **A FAILED read must never look like an empty chat (pre-existing hazard, fixed here).** `ensureLoaded` used to answer a null read (an IPC/db hiccup, a parse failure) by flipping the stub to `messagesLoaded: true` with `messages: []`; the saver's baseline was still the stub, so its very next diff was `db_upsert_messages(changed: [], total: 0)` and Rust ran `DELETE … seq >= 0` — **every stored row of that chat, with no user action at all** (reproduced: 120 rows → 0). Now a stub whose `messageCount > 0` stays a stub when its read fails (the saver patches stubs by meta only — nothing on disk is touched), the open flow retries (3 attempts, 1s/2s apart), and `send` refuses to start a turn on a history that failed to load. Concurrent callers now JOIN one in-flight read (and one returned array) — a send racing the open flow used to parse a second copy and swap every message reference, making the saver re-upload the whole chat.
  - **Sending is refused until the history is loaded — and the engine claims the start.** The chat on screen is interactive while its full read is still in flight, so a user could press Enter, see nothing happen (the bubble only appears after the read), and press it again: two concurrent `runTurn`s on one conversation, each REPLACING the other's messages — the first prompt vanished from the screen AND from disk (reproduced). Two layers: the panes disable Send, ignore Enter and say "Loading this conversation…" while `historyPending` (the typed text is kept), and `send` **claims `drainInFlightRef` before it awaits the hydration** (released by runTurn at registration — and by its deferred worktree-conflict exit, or answering "wait" would leave the chat queueing forever), so any other starter queues behind it. The preview is **`inert`** (not just `pointer-events:none`, which does not stop Tab + Enter on a Plan/retry card), and the engine entry points that read the active chat's messages synchronously (`approvePlan`, `approvePlanAuto`, `retryInMode`, the Launch wake) refuse/hydrate an unloaded chat instead of running on an empty history.
  - **🔴 The ↑ on a queued message CLAIMS the next-turn slot (v1.31.7).** `sendQueuedNow` (the queued chip's "Send now — interrupt the current response") is the THIRD turn starter, and it used to be invisible to the durable-wake effect, whose guard reads only `runsRef || wakeInFlightRef || drainInFlightRef`. The failure (owner report, 2026-11-19, reproduced end-to-end in a browser harness driving the real engine against a fake Ollama + fake Tauri bridge): a background command finished at the same moment the owner clicked that ↑. `sendQueuedNow` aborted the turn, cleared the queue and suspended on `ensureLoaded`; in that window `runsRef` was already empty and no claim was held, so the wake effect read the chat as idle. Its hidden turn hydrated from `conversationsRef` — which still held the PRE-redirect transcript, because the ref lags state by a render — and `runTurn` REPLACES `messages` with that snapshot. The wake's write **erased the interrupting user message**, the redirect's own reply was dropped (`patchMessage: … this turn's output is being dropped`), and the agent carried on with the previous task; to the model its own context looked as if it had been compacted. The fix: `sendQueuedNow` claims **`drainInFlightRef` synchronously, before the abort and before its first `await`** (every exit that never registers releases it — the `ensureLoaded` failure, a rejected turn, and runTurn's own `!convo` bail), so the wake can no longer start in that window: it skips, the completion stays pending, and that turn's finally re-bumps the wake tick so the result is delivered when the redirect turn ends. A redirect is an explicit user interruption, so it outranks a pending completion — the wake then runs with the interrupting message in its history. Pinned by `turn/nextTurnGate.test.ts` section (6) (incident reproduced on the transcript model + source pins, mutation-checked) — the gate doc in `turn/nextTurnGate.ts` now names all three starters.
  - **A second independent review of those fixes (v1.31.0 shipped without them; the two real bugs it found are fixed in v1.31.1).** No data loss in the delta (null read, 2-failures-then-success, meta drift, send after hydration, rapid A→B→A→B all probed against a db.rs-faithful fake). Real but low-likelihood findings: **(1) a read that OUTLIVES its chat leaves a stale promise in `loadsInFlightRef`** — the entry was only dropped by the layout effect that commits a hydration, so a chat deleted (here, or in another window) while its read was in flight left nothing to commit; if it later came back as a stub (a cross-window `upserted` reconcile inserts `[nextItem, ...prev]`; `updateConversation`'s lost-write re-insert), EVERY `ensureLoaded` was handed the stale settled promise — no new read, nothing applied, "Loading this conversation…" until a reload. The commit effect now drops any in-flight entry whose chat is gone or no longer a stub. 🔴 *Bug class: a cache of promises needs cleanup on EVERY exit of the thing it caches, not just the success path of its main consumer — the success path was the only place that deleted.* **(2) a stale `loadFailedRef` flag** — flipping a `messageCount === 0` stub to "loaded" never cleared a flag an earlier failed read had set, so `send` refused a healthy empty chat for good. Both are pinned by `tailFirstGuards.test.ts` (R1b, mutation-checked) and the e2e scenario `--only=outlived` (fails on the v1.31.0 bundle, passes with the fix). **Known and left as-is (low, say so if the owner hits one):** after `OPEN_READ_ATTEMPTS` (3) failed reads the chat stays "loading" with no error text and no Retry button — switching away and back gives 3 fresh attempts (a v1.30.0 failed read DELETED the rows, so this is strictly safer); non-pane callers (`sendQueuedNow`, `startBoardRun`, durable/Launch wakes, sub-agent messages, recovery) don't check `loadFailedRef`, so on a failed read they run a context-less turn on the retained stub (nothing reaches disk — stub saves are meta-only — but `runTurn`'s `createTitle` can overwrite the stored title when `history.length === 0`); `send` puts no deadline on `await ensureLoaded`; between the layout effect that drops a committed in-flight entry and the passive effect that updates `conversationsRef` a caller can start a second read (perf only — a full re-upload on that send).
  - **Historic Thinking blocks mount CLOSED** (`useState(live)`, all three panes). They used to mount open and fold in an effect, so every historic message of a long chat pushed its whole reasoning trace (often tens of KB) through the markdown parser, painted it, and threw it away — and each one mounted while scrolling up was a layout shift above the viewport.
  - **Verified (and how):** `cargo test db_tests::tail` (12 tests incl. "tail is exactly a suffix of the full read"; green on Windows CI); `transcriptWindow.test.ts`, `useTranscriptWindow.test.ts` (SSR first paint), `tailPreview.test.ts`, `hydrateBaseline.test.ts`, `tailFirstGuards.test.ts` (source guards for every piece above, each mutation-checked); **`node scripts/e2e-long-conversation.mjs`** (115 checks) drives the BUILT bundle through a fake desktop bridge for Code, Chat and Kanban (tail-only open, at the bottom, history lands without moving anything, scroll-up anchoring, every message reachable, only meta writes), a send on Code AND Chat after the gate lifts (the prompt and reply are rows N and N+1 on disk), Enter pressed during the load, a FAILED full read (rows intact, retried), an unread chat opened while another streams (meta persisted), a chat that leaves while its read is in flight and comes back as a stub (`--only=outlived`; the bridge records `plugin:event|listen` handlers so a scenario can deliver a cross-window `content-changed`), and a streaming reply (pinned / held still / window intact). (🔴 `bridgeSource` is one big template literal: a backtick in a comment inside it ends the string and the whole script dies with "SyntaxError: Unexpected identifier" — `node --check` after editing it.) 🔴 **Its fake database stores ROWS like db.rs** (a Map of seq → row; unchanged rows skipped; `seq >= total` trimmed; a gap never filled) — the first version used a sparse JS array, a prompt that never reached disk read back as an empty slot with the right `length`, and a real data-loss bug passed every check until an independent review reproduced it. `--only=<scenario>` runs one (mutation-check a fix: break it, run its scenario, expect a failure — the wipe, the Enter gate and the meta persistence were each verified this way); it **fails against the pre-fix build** (`--dist=`). A differential run of old vs new build (same chat, same send) produced **byte-identical** requests to the model — after the load AND with Enter pressed during the preview. **Not verified: WKWebView momentum scrolling** (trackpad inertia while a step mounts) — Chromium only; confirm by scrolling a long chat up fast in the packaged app.
  - **If you add a consumer of the active conversation's messages:** it sees a stub (empty) until the full read lands — use `messagesLoaded`/`messageCount` (`App.tsx`'s `codeChatEmpty` flashed the Ollama setup screen over an opening chat before it did). The Models and Connect panes are not windowed and get no preview (their chats are small) but share the engine, so they get the saver fix and the boot change.
- **🔴 Rust invariants around the db mutex + PTY registry (2026-09 review pass) — each shipped as a real bug, not a theoretical one:**
  - **Never take the DB mutex while holding a PTY registry mutex.** `pty_kill` / `terminal_kill` / `kill_all` / `kill_all_app_ptys` (`src-tauri/src/pty.rs`) now drop the registry guard BEFORE calling `record_kill` (registry lock → release → db write, never both held at once) — the old order let a busy db stall every caller waiting on the same registry lock.
  - **A panic inside a `with_db` closure used to poison the mutex for the rest of the process** — every later save failed with "Content database lock was poisoned." `lock_db` (`db.rs`) now recovers a poisoned lock (`into_inner` + `clear_poison`, logged once per process) instead of propagating the poison; rusqlite transactions roll back on drop, so the connection itself is still valid.
  - **`checkpoint_and_close` sets a process-global `CLOSED` flag** (`db.rs`) so a late fire-and-forget write (a PTY exit record landing after quit) can never lazily reopen the db, re-run migrations, and recreate `-wal`/`-shm` moments before the process actually exits.
  - **`debug_error_insert` is one transaction** (insert + ring-buffer trim), not two autocommit statements — a reader between them could see the ring over its cap, and a crash between them left it that way. All three `debug.rs` commands are `async` (routed through `with_db`): **sync** Tauri commands run on the **main thread** on macOS, so a busy db behind a sync command freezes the whole UI — a class still present in `pty_write`'s activity stamp, `terminal_session_stats`, secrets, and `drive_backup`'s sync entry points (follow-up: convert them).
  - **`drive_import_from` reads the source file OUTSIDE the db lock** (`spawn_blocking` → `fs::read` → THEN `with_db_sync` for the short write step) — reading a multi-GB import file inside a `with_db` closure held the single global content-db mutex for the whole read, stalling every other db user including main-thread sync commands.
- **macOS title bar:** `titleBarStyle: "Overlay"`, `hiddenTitle: true`, traffic lights overlaid — content must leave / drag-handle the top strip (the chat pane grows its drag strip to 50px when the library is collapsed to clear the lights).
- **🍎 macOS Dock-icon right-click menu → "New Window"** (`src-tauri/src/dock_menu.rs`, macOS-only, installed in `setup`). Tauri 2.11.5 has **no** set-dock-menu API (only `set_dock_visibility`) and seals muda's `NSMenu`; the Dock menu is only reachable via the `NSApplicationDelegate applicationDockMenu:` method, which tao's delegate doesn't implement. So we build the menu with **muda** (direct dep pinned `"0.19"` so it unifies with Tauri's transitive muda 0.19.3 → one crate, one `MenuEvent` channel) — one item id `"new_window"`, the SAME id the File menu uses — and add `applicationDockMenu:` to tao's live delegate class via **objc2** (`class_addMethod`, encoding `@@:@`, `object_getClass` on the real delegate instance), returning the leaked muda `NSMenu`. A Dock click fires muda's process-global `fireMenuItemAction:` → Tauri's single `MenuEvent` handler → the existing `on_menu_event` `"new_window"` arm → `open_main_window`, with zero extra dispatch. This is the same "patch the ObjC delegate" hook the quit-paths note above says would be needed to intercept native `terminate:` — so it's now demonstrably doable if we ever want to protect Dock-Quit. **Code-walk + `cargo check` verified only** — a real Dock right-click can't be exercised in CI/build; confirm once on a packaged build.
- **🔴 Keep the sub-agent command allowlist complete — a sub-agent that can't verify is a sub-agent that lies.** Autonomous sub-agents (background chats with no human to approve commands) verify their own work by running it, and `approveCommand`'s sub-agent branch (`shellHandler.ts`) only lets a command through if it survives the full gate: risky gate (`commandSafety.ts`) → `isSubagentCommandAllowed` (first-token set + repo-script pattern, `commandAllowlist.ts`) → mutative gate (`mutativeCommandReason`) unless `isSubagentBuildAllowed` carves it out. The principle: **the allowlist should let a sub-agent do EVERYTHING a developer does to verify work locally — run tests, type-check, build, read git — but deny anything that mutates repo state (installs, deploys, `git push`, `rm`, …).** What's carved out today: test runners `npx tsx` / `npx vitest` / `npx jest` / `npx mocha` (`SUBAGENT_TEST_PATTERNS` — run repo test files, install nothing), type checker `npx tsc --noEmit` (read-only via `readOnlyNpx`), direct compiles `cargo build`/`cargo check`/`go build`/`go vet` (`SUBAGENT_BUILD_PATTERNS`), the project's own `scripts/*.sh` (`SUBAGENT_REPO_SCRIPT_PATTERN`), and everything in `SUBAGENT_DEFAULT_ALLOWED` (read-only inspection, `node`, `npm test`, `cargo test`, `go test`, read-only `git diff`/`log`/`status`). What stays deliberately denied: `npm install`/`npx <arbitrary tool>`/`npm run <script>` (mutative or run-whatever-the-project-defines), `npx vite build`/`npx esbuild` (generic npx build tools, same trust problem as `npm run build`), and all destructive ops. **When a new safe verification tool lands in the repo — a new test runner, a new build command, a new `scripts/*.sh` — its allowlist pattern MUST be added to `src/lib/commandAllowlist.ts` in the SAME change.** Otherwise sub-agents can write the code but can't run the verification, so they hit "not on the allowlist", skip it, and report success on work they never executed (this is exactly how the `npx tsx` gap shipped). The patterns use a standalone-token guard (`(?:\s|$)`, not `\b`) so a hyphenated impostor (`npx tsx-evil`) can't ride through, and `isSubagentBuildAllowed`'s `segments.every(...)` means a carveout can't cover a mutative riding segment (`npx tsx … && npm install` is still denied on `npm install`). Update `src/code/projectContext.ts`'s `CODE_TOOLS_HINT_SUBAGENT` in the same change too — that hint tells sub-agents which commands to reach for, and it must only name invocations that actually survive the gate (the hint says "ACCURACY IS THE WHOLE POINT"). Coverage: `src/lib/subagentTsxAllowlist.test.ts` + `src/lib/subagentRepoScriptAllowlist.test.ts`.
- **🔴 Keep the self-test suite (and its bundled fixtures) OUT of the main chunk — a dynamic import here is load-bearing.** `main.tsx` used to statically `import SelfTestApp` and `useChat` imported a reaper-exemption helper straight from `lib/selfTest.ts`, so the whole suite plus its ~120KB of base64 CLI-boot fixtures compiled into the main chunk **every user** downloads and parses, just to serve a boot-time flag check. Fix: import the reaper-exempt predicate from `src/lib/selfTestIdentity.ts` (dependency-free) and the boot probe (`selfTestEnabled`) from `src/lib/selfTestBridge.ts` — never from `lib/selfTest.ts` outside the self-test surface itself. `SelfTestApp` is dynamic-imported in `main.tsx` (its own chunk, `SelfTestApp-*.js`); verify a change here with `grep -l cliVersion dist/assets/*.js` — it must name only that chunk, never the main one. The boot probe is bounded (3s timeout → `false`) because it sits on every launch's critical path, before `initContentStore`.

---

## ☀️ Keep-awake — the OS sleep assertion (`src-tauri/src/power.rs`, `src/lib/sleepBlocker.ts`)

The Mac must not idle-sleep while agents work **when the user asks for it**. The owner first asked for a "`caffeinate -i` on/off button" and then chose the design that shipped: an **OS-owned, in-process sleep assertion**, engaged automatically while work is in flight. 🔴 **v1.20.0 redesign, at the owner's request: activity alone NEVER engages the assertion any more.** The sidebar toggle — "Computer on during work" — arms the automatic behaviour: OFF ⇒ never hold, the machine may sleep at any time (even mid-run); ON ⇒ hold while agents work, release after the settle window. The old "keep on regardless" manual pin + its optional 30 min / 1 h / 2 h / 4 h auto-off timers were removed with it — there is one mode, and the toggle selects it.

- **🔴 Never spawn a `caffeinate` (or `systemd-inhibit`) child for this.** The requirement is "must die on quit, including force-quit and crash". A child we kill on toggle-off **leaks** if ChatOSS is `SIGKILL`ed or panics — it survives and the Mac never idle-sleeps again until someone notices. There is no hook that runs on `SIGKILL`, so no teardown code fixes it. An in-process assertion is tied to the process **by the OS**: nothing to kill, nothing to leak, and releasing on quit needs no hook at all. `flush_before_quit` calls `power::release_all()` as belt-and-braces only; it is explicitly not the mechanism.
- **The primitive, per platform** — both raw FFI (`#[link]` + `extern`), **no new crate**:
  - macOS: `IOPMAssertionCreateWithName("PreventUserIdleSystemSleep")` / `IOPMAssertionRelease` (IOKit), with `CFStringCreateWithBytes` for the two `CFStringRef`s. 🔴 `PreventUserIdleSystemSleep` is the `caffeinate -i` equivalent — **not** `PreventUserIdleDisplaySleep`, which keeps the screen lit and burns battery. The assertion shows up in `pmset -g assertions` as "ChatOSS is running agents".
  - Windows: `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` to set, `ES_CONTINUOUS` to clear (kernel32). 🔴 It is **per-THREAD** and dies with that thread, so it must NOT be called on the tokio worker a Tauri command happens to land on — `power.rs` owns one immortal `chatoss-power` thread (an mpsc `Sender` parked in a `'static OnceLock`, so the channel never closes) and every call goes through it.
  - Linux: **unsupported, deliberately.** The right answer is logind's `Inhibit` (`what=idle`) over D-Bus, whose returned fd the kernel closes on any death. `zbus` 5.19.0 is **already in `Cargo.lock`** for Linux (via `notify-rust` and `tauri-plugin-single-instance`), so the dependency is nearly free — but the code cannot be compile-verified: `#[cfg(target_os = "linux")]` never compiles on this Mac (golden rule 9), there is no `linux-check` workflow, and the only Linux compile is `release.yml` at release time. `power.rs`'s header carries the exact recipe for whoever can build for Linux. `supported: false` hides the toggle; the automatic path is a silent no-op.
- **No Tauri managed state, on purpose.** The assertion is a property of the *process*, so `power.rs` keeps a process-global `OnceLock<Mutex<Tracker>>`. That sidesteps golden rule 11 entirely — nothing to `.manage()`, so nothing to forget. `main.rs` only has `mod power;` + two `generate_handler!` entries (guarded by `power::tests::main_rs_registers_the_power_commands`).
- **Refcounted by holder key, one key per WINDOW.** Each webview has its own JS module state, so window B going idle must not cancel window A's hold; `Tracker` holds a `BTreeSet<String>` and the assertion is held iff it is non-empty. `engage`/`disengage` fire only on an edge (`next_step`), and `engaged` flips only **after** the OS agrees — a failed engage that still set the flag would make the next reconcile try to release nothing while the UI claimed the Mac was awake.
- **The seam is what makes it testable.** `trait SleepAssertion` isolates the FFI; the refcount, edge and unsupported-platform logic are unit-tested against a counting fake (`cargo test --bin chat-oss power::`). The FFI call itself is not unit-testable — don't try.
- **🔴 THE ROW IS NAMED FOR THE USER.** The control shipped as "Keep
  awake" over a bare "Sleep allowed", and the owner's report was exactly: "i didn't know what this meant."
  It is now **"Computer on during work"** (v1.20.0 relabel, v1.20.1 shortened at the owner's request — the
  label must say what ON buys: the computer is kept from sleeping WHILE AGENTS ARE WORKING), plus a hover
  card (pure CSS `data-tooltip` + `::after`, the same technique as `components/AppDock.css`, with
  `white-space: pre-line` so the newlines break lines, **paragraphs joined with `'\n\n'` so pre-line
  renders a BLANK line between them — the owner explicitly asked for visible paragraph spacing, single
  `\n`s packed the card into one wall of text** — and a `max-width: 250px`, because a nowrap multi-line
  description runs off the window). 🔴 v1.20.1: the card was cut to short sentences at the owner's request
  ("too wordy and confusing") — it explains the consequence ("stops your computer from sleeping while
  agents work") **and** the limit ("your screen can still turn off"), because `PreventUserIdleSystemSleep`
  deliberately does not touch display sleep and a user who expects their screen to stay lit would read
  that as a bug, then the live state ("On — …" / "Off — …" / "Working now: …"). The card is positioned
  ABOVE the row: the toggle is pinned to the sidebar's bottom edge. Do not shorten the label back to
  jargon. The OS primitive name was dropped from the tooltip (it meant nothing to the user); it is still
  on `sleepBlockerSnapshot()` for diagnostics.
- **"Work is running" is read from EXISTING signals, never a new one** (`reportSleepActivity` in `src/lib/sleepBlocker.ts`, one closed union of sources):
  - the six chat engines' `runStatusById`, reported from **`useRunStatusBroadcast`** (`runStatusSync.ts`) — the one place App.tsx already funnels every engine, at the app root;
  - Launch terminal agents, from `useLaunchTerminals`, predicate `!isTerminalAgentSettled(status)` — 🔴 only `starting`/`working`. **Never process liveness**: an `idle` agent is a live CLI parked at its prompt, and holding on that keeps the machine awake forever;
  - the Code engine's background `run_command`s and monitors, from `BackgroundTaskRegistry.bump()` / `MonitorRegistry.bump()` (a long background command outlives the turn that started it, so `runStatusById` goes empty while it runs);
  - the `.aip` background scheduler, from `useBackgroundTasks`' `syncRunningKeys` — 🔴 a scheduled task that HANGS until its 60s force-stop re-holds the assertion every interval (60s run + 60s settle linger ≈ ~3-min gap, shorter than macOS's idle-sleep threshold): the deleted Conformance app's `ping-tick` did exactly this and kept the owner's Mac from ever idle-sleeping while ChatOSS was open (see its section).
- **🔴 The driver is a module singleton, not a hook, because `<CodeSidebar>` unmounts.** The toggle lives at the bottom of the Code sidebar's projects section, and that sidebar is conditionally rendered (`{s === 'code' && …}`); if the assertion's lifetime hung off a mounted view, switching to Chat mid-run would let the Mac sleep under a working agent. Same reason it must not hang off a WINDOW: on macOS a window close is not a quit.
- **`nextSleepGate`** (pure, `sleepBlocker.test.ts`) is the whole decision: `hold = armed && (working || lingering)` — 🔴 the hold REQUIRES the toggle, so with it off nothing ever engages (and the linger still tracks work edges so re-arming mid-run protects instantly). A 60s post-work linger **re-arms from the LAST piece of work** (any working tick clears the pending deadline — same shape as `nextFreezeGate`, so a burst of back-to-back turns can't expire the first turn's countdown). A deadline that isn't in the future is canonicalized to 0. Disarming mid-linger releases immediately — the assertion may never outlive the switch that armed it.
- **The toggle must never lie.** Its switch shows the toggle; a status line + dot + sun/moon glyph show the EFFECTIVE state (`working` / `linger` / `armed` / `idle`). 🔴 The reason derives from `hold` FIRST: with the toggle OFF and agents running, the row must read "Sleep allowed" (`idle`) — a "working"/"Awake" line there would claim a hold that does not exist (this exact lie shipped in the first v1.20.0 draft and was caught by the test suite before release). `armed` = toggle on, nothing running: sleep is allowed until the next agent starts.
- **🔴 Cross-window sync (v1.22.1) — the row is PROCESS-GLOBAL, the gate is per-window.** Each webview runs its own `sleepBlocker` singleton with its own gate, but the OS assertion is one per PROCESS: any window holding it keeps the whole machine awake. Until v1.22.1 each row rendered only its own gate, so with an agent running in window B, window A said "Auto — sleep allowed" while the OS held the assertion (the owner's report: "the windows do not stay in sync"). The fix, both halves:
  - **Rust broadcasts.** `power_set_hold` (from ANY window) emits the full `PowerStatus` — `{supported, held, holders, primitive, reason}` — on **`chatoss://power-status`** to every webview, outside the tracker lock. `Tracker` keys are now `BTreeMap<key, reason>` (`working`/`linger`, sanitized at insert), and `PowerStatus.reason` is the aggregate (`working` if ANY holder works, else `linger`) so a non-holding window can render the truthful label.
  - **Frontend mirrors.** `sleepBlocker.ts` seeds a `globalStatus` mirror from the `power_status` probe (another window may already hold when this one mounts) and keeps it fresh from the broadcast; the view's `hold`/`reason` are `effectiveSleepReason(localGate, mirror)` — LOCAL hold wins (a turn starting in this window paints "working" instantly instead of flashing for the IPC round-trip), a FOREIGN hold overrides the local "sleep allowed", and nothing-held falls back to this window's armed/idle. `foreignHolders` powers the card's "Working now: another ChatOSS window" line. The **`armed` preference syncs too** — `storage` event (shared localStorage) + re-read on focus/`visibilitychange` — because each window caches `armedState` after its first read, and a flip in window A must disarm window B's GATE, not just its switch. Pinned in `sleepBlocker.test.ts` §10 (the composite, the reason sanitizer, the foreign hold/release wiring, and that an unsupported platform never claims a hold even a foreign one).

---

## 🧰 Debugging & observability infrastructure (postmortem backlog, 2026-09)

From the OpenCode terminal-freeze hunt (docs/opencode-terminal-freeze-postmortem.md). Know these BEFORE debugging anything terminal- or bundle-related:

- **Webview error capture** (`src/lib/errorCapture.ts`): `error`/`unhandledrejection` land in the app DB (ring-buffered), a `GET /debug/errors` endpoint on the local launch server, `chatoss debug errors` (CLI), and Settings → Diagnostics. Arm the listener first in any probe — the hunt's root cause was visible for two days because nothing listened.
- **Terminal diagnostics**: `terminal_session_stats` (Rust) + `diagnose_terminal` (Code-engine tool) expose chunks/bytes/last-chunk age, write-acks pending, painted-vs-buffer rows, active DEC modes, and kill attribution (who/why for every PTY kill). Use these instead of hand-writing probes.
- **Prod-parity harness** (docs/prod-parity-harness.md): `scripts/prod-parity-repro.mjs` replays golden CLI boot fixtures (fixtures/cli-boot-streams/, recapture with `scripts/capture-cli-boot.py`) through the BUILT bundle in headless Chromium, asserting paint + query replies + zero window errors. Reproduce packaged-app bugs against the built artifact, never the dev server. CI runs the same suite (release.yml / windows-check.yml).
- **Packaged-app self-test** (`--self-test`): the built app spawns every installed CLI through the real launch pipeline, asserts TUI paint + task delivery + zero captured webview errors, writes `self-test-report.json` to the app data dir, and exits nonzero on any failure. `scripts/run-self-test.sh` gates releases (RELEASE.md step 2b) — a hang is a FAIL, never a wait-forever. It prepends the bundle's own `chatoss` to PATH so the live-CLI steps exercise the CLI shipped in THIS build, not whatever `/usr/local/bin/chatoss` points at — the gate no longer depends on the installed CLI being refreshed first (users still do that from Settings → Launch after a launch-id change, for their own use of the CLI). **It covers only the live CLIs plus the error-capture canary** — the golden CLI boot fixtures are covered by the prod-parity harness instead (bullet above) + `cliBootFixtures.test.ts`, never replayed in this gate: it launches its WKWebView in the background, and a non-frontmost WKWebView throttles timers so aggressively that a pure-computation replay loop (its only progress signal is xterm's timer-gated write callbacks) starves; the live-CLI phase survives the same throttling only because real PTY output events keep waking the event loop.
- **🔴 The self-test gate was VACUOUS in its first version — a check that cannot fail is not a check (2026-09 pre-release review).** It spawned at 80×24 and treated 2 painted rows as "booted" — satisfied by the launcher's OWN `chatoss: launching …` banner (wrapped at 80 cols) before the CLI had emitted a byte — and treated the tty echoing a pasted task in cooked mode as "delivered." Every CLI "passed" in well under a second. **Read the REPORT's numbers (`paintedRows`, `durationMs`, in `self-test-report.json`) after the first green run of any such gate** — 2 rows in 500ms was the banner. Now real, in `src/lib/selfTest.ts`: spawn size matches the real pipeline's shared `src/lib/launchSpawnSize.ts` grid (120×34, `SPAWN_COLS`/`SPAWN_ROWS`) instead of a self-test-only 80×24; boot = ≥3 non-banner content rows (`SELF_TEST_MIN_TUI_ROWS`, `contentRowCount` excludes the banner) AND raw/bracketed-paste mode AND quiet for `settleMs` (2.5s, mirrors `useLaunchTerminals.ts`'s `BOOT_SETTLE_MS`) with no unanswered prompt — a trust dialog is auto-answered via `trustVerdict`/`launchTrust.ts`, anything else (codex's "Update now (runs curl | sh)" banner, an ambiguous dialog) is a `skip` naming the exact prompt text and its options, never a guessed Enter; delivery is the task marker on screen after a bracketed paste (a bare redraw is never a pass), followed by a hold period to catch a CLI that accepts the task then dies; an error-capture CANARY is a real positive control — `runErrorCaptureCanary` reports a marker error through the same path a real capture uses and reads it back BEFORE any "zero captured errors" verdict is trusted, landing in the report's own `checks[]` section (alongside `clis[]`/`fixtures[]`); the fixture replay counts DECRQM queries sent vs. replies received (`decrqmQueries`/`decrqmReplies`) instead of accepting `replies.length > 0` regardless of how many were sent (a reviewer found 1-of-6 counting as a pass); and the exit code (`suiteExitCode` in `selfTest.ts`, mirrored by Rust's `gate_exit_code` in `self_test.rs`) fails on any fail/timeout across `checks`/`clis`/`fixtures`, or on zero live-CLI passes (the zero-fixture-pass rule was removed 2026-09-02 along with the in-app fixture replay itself — see the bullet above).
- **🔴 Self-test isolation — safe to run with ChatOSS already open.** It used to share the running app's data dir: the gate's own launch server overwrote the live app's `launch-server.json` and exited via `std::process::exit` without the clean-shutdown removal, leaving `chatoss launch` reporting "ChatOSS isn't running" until the app was restarted (observed live 2026-09-02). Fixed: `main.rs`, in `--self-test` mode, sets `CHATOSS_DATA_DIR=<app-data>/self-test-data/ChatOSS` (wiped at the start of every run); the launch server honors it (`launch_server_data_dir`, `launch.rs`) and the spawned CLIs inherit the env, so server + CLI agree; `db.rs`'s `data_root` routes the content db + blobs under `<app-data>/self-test-data/` in self-test mode only — the gate's writes (terminal sessions, kill attribution, the error-capture evidence) never touch the user's `chatoss.db`, port file, or Terminal History. Also from this pass: the self-test builder registers the FULL session command surface (modes/resize/state/list/attach/kill_terminal_session) — an unregistered command inside a swallowed catch had silently disabled the self-healing screen recovery; `self_test_finish` refuses outside self-test mode and never returns `Err` (every failure path calls `std::process::exit(1)` directly, so a failing step can't leave the gate hanging on a webview with nothing left to do); and the `--self-test` argv scan uses `std::env::args_os` (never `args`, which panics on non-UTF-8 argv — a path every launch takes, not just this flag).
- **Launch server hardening (2026-09 review).** Per-launch effort records (`launch-launches.json`) are now written under a process-global `LAUNCH_RECORDS_LOCK` via temp+rename (`launch.rs`) — concurrent `POST /launch/configure` calls used to lose records, so an unknown handle got forwarded upstream as a literal model tag (`chatoss-l-…`); an unknown handle now degrades to the default model with no effort. Records expire after 24h (`LAUNCH_RECORD_TTL_MS`), the registry is capped at 512 (`MAX_LAUNCH_RECORDS`), and `GET /v1/models` lists only recent handles. `GET /debug/errors` now opens the app db READ-ONLY with a 1s busy timeout and answers `{"errors":[],"unavailable":"<reason>"}` on any failure — a missing db used to be CREATED by the read itself, so every later error read silently reported "no errors." `chatoss launch <cli> -- <args>` forwards everything after `--` to the CLI verbatim (an `--effort`/`--model` anywhere in that tail used to be eaten by the launcher's own arg parser). `handle_connection` clears `O_NONBLOCK` on the accepted socket FIRST THING, before any read — `examples/launch_e2e.rs`'s standalone test server had re-introduced the postmortem's accepted-socket-inherits-listener's-O_NONBLOCK flake.
- **Secret redaction false positives** (`src/lib/redact.ts`, postmortem card 10). `redactSecrets` runs on every Code-engine tool result BEFORE the model sees it — and because most tool-result text IS source code, an early version mangled ordinary code: `const token = nextToken();` became `const token = [REDACTED:env:token]`, and `Token = Union[str, bytes]` broke mid-expression (81 monaco files / 1,370 lines corrupted in one sweep). Fixed with a code-shape control: a bare value in a `name = value` / `name: value` slot redacts only when the name is ALL-CAPS/env-style or the separator is a no-space `=` (env dumps, `.env`, CLI flags); a code-style assignment redacts only when the value carries digits or punctuation — a statement terminator, a call/index/generic/brace, a CamelCase type name, or a digit-free identifier/member path all pass through byte-identical. A quoted literal in a secret-named slot still redacts regardless. `src/lib/redact.test.ts` pins ~20 real code lines. Lesson: the tool-result path is mostly SOURCE CODE — a redaction marker in place of code is corrupted code the model may write straight back to disk.
- **Pipeline guards** (docs/lint-guards.md): `scripts/check-unraced-invokes.mjs` + `scripts/check-async-blocking.mjs` run inside `npm run build`. New code must wrap terminal/PTY `await invoke(…)` in `raceTimeout` and put blocking Rust work behind `spawn_blocking` (or an exact `// async-blocking: exempt — <reason>` marker — the guard is deliberately grep-shaped, keep the format exact).
- **Durable-execution tools** (Code engine): `run_command` accepts a background option (task id + completion wake) for long builds/tests/installs that finish on their own — the Rust executor kills the process at its default timeout and there is no cancel tool yet (follow-up: `cancel_background_task`); `check_background_task` re-queries Rust when the JS-side entry still says running, and marks a terminal status notified so there is no second wake turn; it paints a `⚙ check_background_task — <cmd> — still running` line (it used to paint NOTHING, so a polling agent looked like it was just repeating "I'm waiting…") and goes through the per-turn **`BackgroundPollGuard`** (`turn/backgroundPollGuard.ts`): every still-running result tells the model it will be resumed, and the 3rd consecutive still-running check ENDS the turn (monitor/cancel tools between polls don't reset the streak; real work does). The tool description and both prompts (`projectContext.ts`, `prReviewPrompt.ts`) say never to poll; 🔴 every turn the ENGINE starts (a completion wake, a queued drain, a sub-agent follow-up, a lane's Continue) runs on **that conversation's own model** — `runTurn` resolves `options.model ?? conversation.model ?? chat.modelName` (the default — what that chat shows when it IS on screen); it used to fall straight to `activeModel`, the chat ON SCREEN, so a build's wake in one chat ran on whatever model another chat used (`backgroundTasks.test.ts` pins it); a background-done event that beats the JS registration is stashed and reconciled once the entry exists. A `monitor` watch tool, `tmp/scratch/` per-project scratchpad (created — and now EXPIRED — only in mutating modes, behind the same `!blocksProjectWrites(mode)` gate; `prReviewMode.test.ts` pins both lines), and a per-project `MEMORY.md` surfaced at session start — read from DISK every turn (a session-long cache used to let `append_memory` overwrite a concurrent edit made by the user, another window, or a Launch CLI). Append durable lessons to MEMORY.md as you work — the next model resumes from it.
- **🔴 Scratch is disposable, and MEMORY.md is a log whose NEWEST entries matter (2026-12 disk-hygiene fix).** `tmp/scratch/` used to be created every turn and advertised for "logs, captures, and intermediate artifacts" with no expiry and no size guidance; agents took it literally and one real project's scratch held xcodebuild DerivedData, `.xcresult` bundles and simulator logs until the disk was ~36 GB lighter. Now `pruneScratchForProject` (`scratchpadApp.ts` → `pruneScratchIfDue` in `scratchpad.ts`, called at turn start) deletes entries untouched for 21 days — 3 days once the folder passes ~2 GB — at most once per project per 6 h (the slot is claimed BEFORE measuring, so two engines never both scan; it never throws into a turn); the confined delete is `scratch_prune` in `src-tauri/src/storage.rs` (clamps the age to ≥ 1 day, so nothing newer than a day is ever touched; `path_sizes` measures with a time budget and reports `truncated` → "≥"). 🔴 A file's age is `last_touched` = the NEWEST of mtime, creation time and (Unix) ctime, NOT mtime alone: `tar x` / `unzip` / `cp -p` / `rsync -t` write a brand-new file with an OLD mtime, and a prune that trusted it would delete the file seconds after an agent put it there (ctime cannot be backdated — setting an mtime bumps it). So the Rust tests can no longer age a file by backdating its mtime; they move the CLOCK forward (`clock(days)`) instead. `pruneScratchIfDue` also skips the whole automatic prune unless the project's own git agrees the folder is disposable (`projectOwnsScratch` in `scratchpadApp.ts` → the pure `scratchOwnedByProject`): any tracked file under `tmp/scratch` (`git ls-files`) means the project committed something there and opted out, and `git check-ignore -q -- tmp/scratch` exiting 1 (NOT gitignored) means it is project content rather than agent litter; exit 0 (ignored) means prune; any other answer or a git timeout skips the round. 🔴 Exit 128 — git's code for EVERY fatal error — also skips the round, it is never "not a repo, so prune": dubious ownership (common on Windows/network drives), a corrupt or DAMAGED `.git` (git then walks UP and prints the very same "not a git repository (or any of the parent directories)"), and a linked worktree whose admin folder is gone all exit 128 while the project's committed files are still on disk, and nothing in the answer tells them from a plain folder. So only a folder the project's own git says is IGNORED is expired automatically; a non-repo folder is not (the manual **Clear old scratch…** button still clears it). Real-git tests for each case live in `scratchPrune.test.ts`. The manual **Clear old scratch…** button is the user's explicit act and does not ask git. `SCRATCHPAD_HINT` is BUILT from the same constants, so the promise to the agent cannot drift from the enforcement, and it names what does NOT belong there (build output — DerivedData, `.xcresult`, `node_modules`, `.app`/`.ipa`/`.apk`, simulator data, recordings) and where it goes instead (an OS temp folder outside the repo: `xcodebuild -derivedDataPath` / `-resultBundlePath`). `trimMemoryForContext` (`memoryNotes.ts`) used to keep the OLDEST 6 KB of an append-only log — after the first few weeks the model never saw a recent lesson. It now keeps a capped header + an "older entries omitted" marker + the NEWEST whole sections that fit (`splitMemorySections`; every cut goes through `sliceHead`, which never splits an emoji's surrogate pair — a lone surrogate makes some providers 400 the whole request), and `append_memory` stops promising "the next session will see this note" once the file outgrows `MEMORY_CONTEXT_MAX_CHARS` (`describeMemoryFile`). Keep entries short. The write-ack watchdog is reset in `createXterm` (it used to stay stood-down for a card's whole remaining life after the paint ladder's first rebuild). The Windows background-process monitor matches the COMMAND LINE via PowerShell `Get-CimInstance Win32_Process` (`useChat.ts`), not the image name — npm-shim CLIs run as `node.exe`, so a `tasklist /FI "IMAGENAME eq …"`-style probe never matches them.
- **Debug ledger**: during any multi-session hunt keep `tmp/debug/LEDGER.md` live (template: docs/debug-ledger-template.md) — primary repro status + hypotheses tried/disproven/confirmed. Full decision tree: docs/debugging-runbook.md.

Sub-agent sandbox rules that bite (all confirmed in wave 1):

- Worktrees deny `npm install` and `npm run build`; `npm test` still works because npx/tsx resolve through the main checkout's node_modules. Verify build stages individually (`npx tsc --noEmit`, the two guard scripts) and flag that the orchestrator must run the full build post-merge.
- `scripts/run-tests.mjs` auto-discovers every `*.test.ts` under src/ — never name a helper file that way.
- New Tauri command names must be added to the registered-commands fixtures (`src/lib/registeredCommands.test.ts` greps every src file for `invoke('…')`).
- New Code-engine tools must be added to `HANDLED_CODE_TOOL_NAMES` + `codeToolSchemas` (codeToolSchemas.test.ts catches the schema side; the system-prompt tool list needs a matching line).
- React StrictMode double-invokes effects in dev — registries must be idempotent (guard by ref, never clear on cleanup).
- The `with_db` funnel (`src-tauri/src/db.rs`) is the choke point for the spawn_blocking rule; its 2-arg closure signature is load-bearing — update ALL callers when touching it.
- Parallel worktrees + overlapping files = single-file additive merge conflicts (import blocks, tool-name lists). Land merges one branch at a time; the conflicts are usually "keep both sides."
- A worktree-root `node_modules` SYMLINK (the cargo `include_str!` xterm-assets workaround) gets swept into the engine's WIP commit — `.gitignore`'s `node_modules/` pattern matches only directories, not symlinks — and then blocks the worktree merge with "would lose untracked files: node_modules". Never create one at the worktree root; if one exists, `git rm --cached node_modules` before finishing.

## Keep this file current

When you discover something essential that future agents would otherwise have to rediscover — a non-obvious convention, a WKWebView quirk, a new subsystem, a load-bearing invariant — **add it to this file** in the relevant section. Prefer a short, concrete note (what, why, where) over prose. This file is the project's shared memory; treat keeping it accurate as part of finishing the task.
