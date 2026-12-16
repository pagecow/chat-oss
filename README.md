# ChatOSS

**A new open source OS for AI.** ChatOSS is a local-first desktop workspace where AI models and agents do real work — chat, write code across your repos, plan on a Kanban board, connect your tools, and install apps — on local models, Ollama Cloud, or your own API keys. Free and MIT-licensed. Built with Tauri (Rust) and React.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

> 💛 **Support ChatOSS** — If you find this app useful, please consider [**sponsoring my work**](https://github.com/sponsors/pagecow), or just star the repo. Sponsorships let me keep developing and maintaining ChatOSS in my own time.

## What's inside

ChatOSS is the shell; each **app** is one click away in the dock — **Code, Kanban, Chat, Models, Connect, Drive, APIs, Apps** and **Docs**.

- **Code** — open a project folder and work in an agentic coding environment: file tree, Monaco editor and diff view, a real interactive terminal, and a coding agent that reads, searches, edits files and runs commands. Path confinement is enforced in two layers (a lexical JS check plus canonicalized confinement in Rust), and autonomy modes decide when the agent has to ask first:
  - **Agent / Auto / Plan / Ask** — full tools with approval, full tools with approval only for risky commands, read-only planning, or read-only Q&A.
  - **Orchestrate** — delegates to parallel sub-agents, each in its own git worktree.
  - **Launch** — delegates to OpenCode, Claude Code or Codex running in live terminals.
  - **PR Review** — reviews a GitHub pull request and posts only what you approve.
- **Kanban** — projects and boards you manage by hand *and* through an in-app AI agent that creates and edits cards, labels, subtasks and comments with tool calls.
- **Chat** — streaming chat with any model: collapsible reasoning, image attachments for vision models, edit-and-resend, projects, and several conversations running in the background at once.
- **Models** — browse, pull and curate models (local Ollama models, Ollama Cloud models, and the optional ChatOSS Cloud catalog); the composer's model picker shows capability badges (`thinking`, `tools`, `vision`).
- **Connect** — an MCP client: one-click connectors (GitHub, Stripe, Vercel, Supabase, Resend, Gmail, Expo) plus custom HTTP/stdio servers. Once connected, a server's tools are available to the AI in every app.
- **Drive** — a built-in file manager for what your apps and agents create: a container per app, a shared area, and a trash.
- **Apps** — an app platform: install third-party `.aip` apps (a zip of HTML/CSS/JS) that run in a sandbox and use the same models and tools through `window.chatoss.*`. **Docs** has the full developer guide and **APIs** lets you explore what the platform exposes.
- **Local-first** — conversations are stored on your machine and searchable. A guided setup walks you through installing and starting Ollama and offers a one-click first model; Light, Dark or Auto appearance.

ChatOSS defaults to **`gemma4:12b`**. On first run it suggests the largest `gemma4` size that fits your machine's RAM and free disk (from `gemma4:31b` down to the lightweight `gemma4:e2b`) and offers to pull it for you. It prefers GGUF builds over `-mlx` ones, because Ollama's MLX runner can't process images for vision models.

## Install

Paste one line into a terminal. It downloads the newest release and installs it. These are the same
scripts shown on [**chatoss.ai/download**](https://chatoss.ai/download).

**macOS or Linux**

```bash
curl -fsSL https://chatoss.ai/install.sh | sh
```

**Windows** (PowerShell)

```powershell
irm https://chatoss.ai/install.ps1 | iex
```

Prefer a regular installer? The `.dmg` (macOS), `.exe` and `.msi` (Windows), and `.AppImage`, `.deb` and
`.rpm` (Linux) are all on the [**Releases page**](https://github.com/pagecow/chat-oss-releases/releases/latest).

The macOS app is signed and notarized, so it opens normally. The Windows build isn't code-signed, so
SmartScreen may warn on first launch — choose **More info → Run anyway**.

> Local models run on [**Ollama**](https://ollama.com) — see [Prerequisites](#prerequisites). Ollama Cloud models and your own API keys need no local install.

## Prerequisites

To run models locally, ChatOSS connects to an [**Ollama**](https://ollama.com) daemon. Install Ollama, then:

```bash
ollama serve              # start the daemon (listens on http://localhost:11434)
ollama pull gemma4:12b    # pull the default model
```

If Ollama isn't installed or running when you open ChatOSS, the app detects it and guides you through
setup, then reconnects on its own. With Ollama connected but no models pulled, it offers a one-click
download of a `gemma4` model sized to your hardware.

## Build from source

For development, or to build your own installers, you'll also need:

- [Rust](https://rustup.rs) (stable toolchain, via rustup)
- Node.js 20+ with npm 9+

```bash
npm install
npm run tauri -- dev          # run the desktop app in dev mode
```

Other scripts:

```bash
npm run dev                   # Vite dev server (browser only)
npm run build                 # type-check + production web build
npm run tauri -- build        # build a release bundle for your platform
npm run tauri -- build --debug
```

Releases: pushing a `v*` tag triggers the GitHub Actions workflow at
[.github/workflows/release.yml](.github/workflows/release.yml), which builds the Windows and Linux
installers into a draft GitHub Release. The macOS universal build is signed, notarized and attached by
the maintainer; publishing the release then mirrors it to the public
[chat-oss-releases](https://github.com/pagecow/chat-oss-releases) repo, which the in-app updater and the
install scripts at chatoss.ai read from. See [RELEASE.md](./RELEASE.md).

## Project Structure

```text
chat-oss/
├── src/
│   ├── components/   # Chat UI — ChatPanel, ModelSelector, OllamaSetup, Settings…
│   ├── kanban/       # Kanban board + the AI agent engine (useKanbanChat, kanban tools)
│   ├── code/         # Code mode — CodeSection, useCodeChat (agent engine), useCodeSession (workspace), Terminal, WorkArea…
│   ├── lib/          # ollama.ts (Ollama HTTP client), codeTools.ts, kanbanTools.ts
│   └── App.tsx       # app shell, theme, conversations, section switching
├── src-tauri/        # Tauri (Rust) shell — PTY, file confinement (confine_to_root), agent_exec
└── package.json
```

## Models: local first, cloud optional

- **Local** — any model served by your own Ollama daemon (or another local server such as KoboldCPP or LM Studio). Nothing leaves your machine.
- **Ollama Cloud** — Ollama-hosted `:cloud` models, **free** in ChatOSS: sign in to the Ollama app (or paste an Ollama API key in Settings → API Keys) and they just work.
- **Your own API keys** — connect any OpenAI-compatible provider in Settings → API Keys, or a local server such as KoboldCPP or LM Studio in Settings → Local Servers. **Free** — you pay your provider directly.
- **ChatOSS Cloud** *(optional, paid)* — a hosted option at [chatoss.ai](https://chatoss.ai) that proxies a catalog of models through OpenRouter. It needs a ChatOSS account and is the only part that talks to the ChatOSS backend. The backend is not part of this repository; the desktop app runs fine without it.

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md). For the architecture and
the agent engine, read [AGENTS.md](./AGENTS.md). Please report security problems privately, as described in
[SECURITY.md](./SECURITY.md).

## License

[MIT](./LICENSE)
