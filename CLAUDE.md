# CLAUDE.md

**The full guide for working in this repo lives in [AGENTS.md](./AGENTS.md). Read it first.**

It covers what the app is, the architecture map, how the Kanban AI agent works (and the
Codex-style principles that made it reliable), the build/deploy workflow, and the WKWebView
gotchas that bite if you only test in a browser.

A few rules you must not miss (full detail in AGENTS.md):

- **Standing delivery rule:** after any code change → `git commit` + `git push` to `main`. That is the
  whole standing rule. The user installs new versions by clicking **Update** in ChatOSS once a release
  is live.
  **Do NOT `npm run tauri build` or swap `/Applications/ChatOSS.app` unless the user explicitly asks
  for a local build** — they ask only when they want to test a big change before cutting the release;
  most of the time they just want the release cut. Detail + the swap procedure (including the 🔴
  never-`rm -rf`-the-`.old`-bundle rule): AGENTS.md golden rule #1 step 4.
- **Verify in the packaged Tauri app, not just the Vite/browser preview** — the real runtime is WKWebView, where drag-drop, window-drag, and streaming differ from Chrome.
- **Default UIs to light mode.**
- **Everything must work on Windows + Linux too, not just macOS** — no POSIX-only shell
  commands, no `'/'`-splits on OS paths, CREATE_NO_WINDOW on every Rust spawn. Full rules +
  command-translation table: AGENTS.md golden rule #9. For `src-tauri/` or command-string
  changes, run `gh workflow run windows-check.yml`.
- **Anything ChatOSS (or an agent it runs) creates on the user's disk needs an owner, an expiry and a
  visible size** — worktrees, review checkouts, scratch, memory files. A creator without a retirer is a bug
  (a user's project once held ~36 GB of it). AGENTS.md golden rule #12.
- **Keep AGENTS.md current** — add any new essential knowledge there as you learn it.

This file is intentionally short; AGENTS.md is the source of truth.
