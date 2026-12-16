# ChatOSS

**A local-first desktop workspace for AI models.** Chat, manage projects on a Kanban board, and let a coding agent plan, edit files and run commands in your project folder. Run any [Ollama](https://ollama.com) model entirely on your machine, or opt in to cloud models. Built with Tauri (Rust) and React.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

> 💛 **Support ChatOSS** — If you find this app useful, please consider [**sponsoring my work**](https://github.com/sponsors/pagecow), or just star the repo. Sponsorships let me keep developing and maintaining ChatOSS in my own time.

## Features

- **Three modes** — switch from the top tab between a streaming **Chat**, a **Kanban** project workspace, and a **Code** agentic coding environment.
- **AI agent on the board** — in Kanban mode, an in-app agent manages projects and tasks for you through tool calls: creating and editing cards, labels, subtasks, and comments, and breaking complex work into a live, step-by-step checklist.
- **Projects & background runs** — organize chats under projects (and drag a chat from one project to another), and run several conversations at once in the background, each with its own model and a live status indicator.
- **Web context** — the Kanban agent can fetch and read web URLs, and keeps the current board state in view as it works.
- **Code mode** — open a project folder and work with an agentic coding GUI: a file tree + Monaco editor/diff editor + a real interactive terminal. A coding AI agent drives `read_file`, `list_dir`, `search`, `write_file`, and `edit_file` (exact-string replace) tools to explore, modify, and build your codebase. Path confinement is enforced in two layers (lexical JS check + Rust canonicalized confinement) so the agent can only access files within the open project. Autonomy levels (`full-auto`, `auto-edit-ask-commands`, `ask-everything`) control whether commands require approval before running.
- **Local chat** with any installed Ollama model, with streaming responses and Markdown rendering.
- **Model manager in the composer** — switch models, see size and capability badges (`thinking`, `tools`, `vision`), and `ollama pull` any model by name with live download progress.
- **Reasoning** — for models that support it, the step-by-step thinking is shown in a collapsible block. Toggle it on/off in the composer.
- **Images** — drag-and-drop, paste, or attach images to a message for vision-capable models. The attach button only appears when the selected model reports the `vision` capability; images are downscaled before sending.
- **Copy code** — fenced code blocks get a hover copy button.
- **Appearance** — Light, Dark, or Auto (follows your system), set in Settings. Defaults to Auto.
- **Edit & resend** — hover a message you sent and edit it; the conversation re-runs from that point (keeping any attached images).
- **Guided setup** — if Ollama isn't installed or running, ChatOSS walks you through it (download button, copy-paste commands, one-click start) and reconnects automatically. If your configured server URL is wrong, it discovers the port Ollama is actually listening on and corrects the setting.
- **First-run model** — when Ollama is connected but has no models, ChatOSS offers a one-click download of the default model so you can start chatting right away.
- **Settings** — configure the system prompt, the Ollama server URL, and whether reasoning is on by default.
- **Conversations** are stored locally and searchable.

ChatOSS defaults to **`gemma4:12b`**. On first run it suggests the largest `gemma4` size that fits your machine's RAM and free disk (from `gemma4:31b` down to the lightweight `gemma4:e2b`) and offers to pull it for you. It prefers GGUF builds over `-mlx` ones, because Ollama's MLX runner can't process images for vision models.

## Install

Prebuilt installers for macOS, Windows, and Linux are attached to every tagged release on the
[**Releases page**](https://github.com/pagecow/chat-oss-releases/releases/latest) — download the file for your
platform there, or run one of the commands below. Each command pulls the **newest** release automatically.

> ChatOSS needs a local **Ollama** daemon to talk to — see [Prerequisites](#prerequisites).

### macOS (Intel + Apple Silicon)

One universal `.dmg` runs natively on both architectures. This downloads it, copies the app into
`/Applications`, and cleans up:

```bash
curl -fL -o /tmp/ChatOSS.dmg \
  "$(curl -fsSL https://api.github.com/repos/pagecow/chat-oss-releases/releases/latest \
     | grep -o 'https://[^"]*_universal\.dmg')"
VOL=$(hdiutil attach -nobrowse /tmp/ChatOSS.dmg | tail -1 | awk '{print $NF}')
cp -R "$VOL/ChatOSS.app" /Applications/
hdiutil detach "$VOL" -quiet && rm /tmp/ChatOSS.dmg
```

The macOS app is signed and notarized, so it opens normally. If macOS still blocks it after a browser
download, clear the quarantine flag after copying the app:

```bash
xattr -dr com.apple.quarantine /Applications/ChatOSS.app
```

### Windows

`curl.exe` ships with Windows 10 and later. In **PowerShell**, download the installer and launch it:

```powershell
$url = (Invoke-RestMethod https://api.github.com/repos/pagecow/chat-oss-releases/releases/latest).assets |
  Where-Object name -like '*_x64-setup.exe' | Select-Object -ExpandProperty browser_download_url
curl.exe -L -o "$env:TEMP\ChatOSS-setup.exe" $url
& "$env:TEMP\ChatOSS-setup.exe"
```

The build isn't code-signed, so SmartScreen may warn on first launch — choose **More info → Run anyway**.
A `.msi` is also attached to each release if you prefer it over the `.exe`.

### Linux

The `.AppImage` is self-contained — download it, mark it executable, and run:

```bash
curl -fL -o ChatOSS.AppImage \
  "$(curl -fsSL https://api.github.com/repos/pagecow/chat-oss-releases/releases/latest \
     | grep -o 'https://[^"]*_amd64\.AppImage')"
chmod +x ChatOSS.AppImage
./ChatOSS.AppImage
```

On Debian/Ubuntu you can install the `.deb` instead:

```bash
curl -fL -o /tmp/chatoss.deb \
  "$(curl -fsSL https://api.github.com/repos/pagecow/chat-oss-releases/releases/latest \
     | grep -o 'https://[^"]*_amd64\.deb')"
sudo apt install /tmp/chatoss.deb
```

An `.rpm` is also published for Fedora/RHEL.

## Prerequisites

ChatOSS connects to a local [**Ollama**](https://ollama.com) daemon. Install Ollama, then:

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

Releases are produced automatically: pushing a `v*` tag triggers the GitHub Actions workflow at
[.github/workflows/release.yml](.github/workflows/release.yml), which builds the macOS (universal),
Windows, and Linux installers and publishes them straight to a GitHub Release — no manual publish step.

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
- **Ollama Cloud** — Ollama-hosted `:cloud` models.
- **ChatOSS Cloud** — a hosted option at [chatoss.ai](https://chatoss.ai) that proxies a catalog of models through OpenRouter. It needs a ChatOSS account and is the only part that talks to the ChatOSS backend. The backend is not part of this repository; the desktop app runs fine in local-only mode without it.

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md). For the architecture and
the agent engine, read [AGENTS.md](./AGENTS.md). Please report security problems privately, as described in
[SECURITY.md](./SECURITY.md).

## License

[MIT](./LICENSE)
