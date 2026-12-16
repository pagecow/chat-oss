# Agent-Orchestration APIs — letting a `.aip` app supervise coding agents

**Goal:** a `.aip` app that spawns and supervises interactive coding CLIs (Claude Code, Codex, Aider, anything) should be able to **drive them reliably and know what they are doing**, using OS-provided facts instead of scraping bytes and guessing. Today the terminal API exposes a raw byte stream and a process-exit event, which is not enough to build an orchestrator on — so every such app re-implements the same fragile heuristics, differently, and each one breaks in its own way.

This document is the program plan and the source of truth for the "agent-orchestration APIs" task. Execute it **phase by phase**; Phase 1 alone removes the most damaging failure.

Effort legend: **S** (few-line wire-up) · **M** (real feature) · **L** / **XL** (large / architectural). Risk: Low / Med / High.

---

## Where this came from (real evidence, not speculation)

Term Coder (external `.aip`, an AI orchestrator that spawns coding agents in git worktrees) was debugged across v1.10 → v1.12. Every one of these was ultimately worked around **in app JS**, but each workaround is a guess about state the OS already owns:

| Symptom observed | Actual cause | Workaround the app had to ship |
|---|---|---|
| A task prompt sat in Claude Code's input box **unsubmitted for 10+ minutes** | `session.write(text)` then `session.write("\r")` land in one `read()`; an Ink TUI treats a large chunk as a **paste**, and `\r` inside pasted content becomes a literal newline, not Enter | Type text → wait for the terminal to fall quiet → send `\r` alone → scrape the input box to verify → escalate `\r`, `\r`, `\n` |
| Orchestrator "monitoring" produced nothing for minutes | Waiting on process **exit**, but a coding CLI is a REPL and never exits | Invent a "turn finished" signal from 4s of silence + a prompt-glyph regex |
| Turn-complete was **never** detected for Claude Code | The idle test required a prompt glyph at the end of output; Claude Code draws chrome *below* its input box (`⏸ manual mode on`), so the glyph is 2–4 lines up | Scan the last N lines for a prompt line or known idle chrome, per-CLI |
| Orchestrator was blind between explicit reads | The only window into a terminal is spending a tool call on `getOutput()` | Inject a hand-rolled "live snapshot" of every session into the system prompt each turn |
| Cross-turn state was lost (which agents/worktrees exist) | `runTurn` does not accept tool results back in `messages` | Flatten state into prose + re-derive it from app-side registries |
| Tool chips stuck "running 6m 05s" with empty results | `terminal.exec` appears never to settle while an unanswered permission prompt is up | Race every tool call against an app-side timeout |

The pattern: **the app is inferring, from a byte stream, things the host layer can observe directly.**

---

## The capability pattern

These are additions to existing namespaces (`terminal`, `chat`), not new capabilities, so most of the 5-step recipe in `native-surfaces-roadmap.md` applies in reduced form: **Rust owns the boundary → bridge → proxy → docs**. No new manifest strings and no new approval labels are needed — `terminal` and `chatApi` already gate all of this. That makes these unusually cheap for their value.

---

## Phase 1 — Terminal input fidelity (do this first)

**This is the highest-value item in the document.** It is the difference between an orchestrator that works and one that silently hangs, and it is mostly plumbing.

| Item | Effort | Risk | Notes |
|---|---|---|---|
| `session.key(name)` — semantic keypress | S–M | Low | `'enter' \| 'up' \| 'down' \| 'left' \| 'right' \| 'escape' \| 'tab' \| 'ctrl+c'` (extend as needed). Guarantees the byte reaches the child as an **isolated read**, so a TUI handles it as a keystroke rather than folding it into a paste. |
| `session.paste(text)` — bracketed paste | M | Low | Wrap in `ESC[200~ … ESC[201~` **only when the child has enabled bracketed-paste mode** (`CSI ?2004h`). This is the crux: only the host sees the child's mode set; an app cannot know whether to bracket, and guessing wrong either breaks the Enter (today) or injects literal `[200~` garbage. |
| Track DECSET `?2004` per session in Rust | S | Low | Needed by `paste()`. Sniff the child's output stream in the PTY reader for `?2004h` / `?2004l`. Optionally expose as `session.modes()`. |

**Why the OS must own this:** an app writing raw bytes has no way to force read-boundary separation and no visibility into paste mode. Every app driving an interactive CLI hits this, and each invents a different unreliable delay.

**Bonus:** `key()` also retires the escape-string plumbing every such app writes by hand (Term Coder has a `parseTerminalEscapes` function whose only job is turning the literal string `"\\x1b[A"` into bytes, because escape sequences arrive from a model as text).

Where: `src-tauri/src/pty.rs` (new commands beside `terminal_write`, line ~372; register in `generate_handler!` in `src-tauri/src/main.rs`) → `src/lib/terminalApi.ts` (`AppTerminalSession`, line ~54) → `src/lib/appBridge.ts` → `src/lib/appBridgeProxy.js` → docs.

---

## Phase 2 — Terminal observability (rendered screen, not raw bytes)

| Item | Effort | Risk | Notes |
|---|---|---|---|
| `session.getScreen()` — the visible grid as resolved plain text | M | Low | Today `getOutput()` returns the **raw byte buffer** (`src/lib/terminalApi.ts` — `outputBuffer`, capped at `MAX_BUFFER = 65536`, line ~260). Every consumer therefore ships its own ANSI stripper. Term Coder's has had two bugs, one of which collapsed runs of spaces and silently broke every regex built on it. |
| `session.getCursor()` → `{ row, col }` | S | Low | **This one line of state replaces an entire class of heuristic.** "Is the cursor sitting on an input line" is a fact the terminal model has; apps currently guess it from glyph regexes over `❯ › » $ >` plus per-CLI chrome strings. |
| `session.getOutput({ since })` — delta reads | S–M | Low | Polling currently re-returns the whole scrollback, so a monitoring app re-processes and re-sends text it has already seen (directly wasteful when that text goes into a model's context). Return new bytes plus an opaque cursor token. |

**Implementation note (important — do not assume the host already has a buffer):** `src/lib/terminalAssets.ts` bundles the xterm.js UMD builds and injects them **into the app's iframe** for `terminal.mount`, so for `.aip` sessions the *app* instantiates xterm, not the host. The host's own xterm usage is `src/code/Terminal.tsx` (the Code section). So `getScreen()`/`getCursor()` require the host to keep a **headless xterm instance per app PTY session**, fed from the same reader that fills `outputBuffer` — or to use `@xterm/addon-serialize`. Budget for that; it is the real work in this phase. Consider making it opt-in per session (`spawn({ trackScreen: true })`) to avoid paying for it on sessions that only `mount()`.

---

## Phase 3 — Session state: busy vs waiting for input

| Item | Effort | Risk | Notes |
|---|---|---|---|
| `session.isWaitingForInput()` / `session.onStateChange({ busy, foregroundProcess })` | M | Med | **The actually-missing primitive for agent supervision.** A coding CLI never exits, so `onExit` is useless as a completion signal, and apps resort to "N seconds of silence + a prompt regex" — which mis-fires when an agent pauses mid-work and misses entirely when a CLI's chrome doesn't match. |

The host can observe this properly: the PTY's **foreground process group** (`tcgetpgrp`) and whether that process is blocked reading the tty (on macOS/Linux the process state is inspectable; `sysinfo` is already suggested elsewhere in the roadmap for a similar need). Even a coarse `busy: bool` derived from "foreground pgrp is blocked on a tty read" would be strictly better than every app's timing heuristic, and it is the signal an orchestrator needs to decide "this agent's turn is done, review and merge."

---

## Phase 4 — `chat.runTurn` boundary for multi-turn orchestration

| Item | Effort | Risk | Notes |
|---|---|---|---|
| Accept `role: 'tool'` in the inbound `messages` array | S–M | Low | **The plumbing already exists.** `src/lib/chatApi.ts` builds exactly these internally during a turn (`workingMessages.push({ role: 'tool', content: …, tool_name })`, lines ~276–308). The gap is only at the app boundary: an app cannot pass tool results back in, and does not get them out. So all cross-turn tool context must be laundered into prose — Term Coder injects a hand-built "LIVE APP STATE" block into the system prompt every turn purely to tell the model which agents and worktrees exist. |
| Return `result.stopReason` | S | Low | **Largely resolved 2026-08-13: the cap is gone.** `MAX_TOOL_ROUNDS = 8` was removed from `src/lib/chatApi.ts`; the loop is now unbounded (`for (let round = 0; ; round += 1)`, the same shape `useCodeChat.ts` uses), so "we hit the cap mid-workflow" is no longer a way a turn can end and the ambiguity it caused is gone. A turn now ends only when the model stops calling tools or the caller aborts — and `result.aborted` already distinguishes those two. An explicit `stopReason` would still be tidier if more end states appear later, but it is no longer blocking. |
| ~~Expose / allow raising the cap for orchestrator-style apps~~ | — | — | **Done 2026-08-13 — the cap was removed outright rather than raised or surfaced.** An app no longer has to plan its phases around a ceiling. What still bounds a turn: the model returning no tool calls (the normal exit), the caller's `AbortSignal`, and per-round `capToolResult` + `fitToContext` on context growth. Note the Kanban/Models/Connect engines still cap at 8 — they are separate loops, and unlike this one they DO say so in the transcript. |

---

## Phase 5 — Lower priority (real, but not blocking)

| Item | Effort | Risk | Notes |
|---|---|---|---|
| `terminal.listSessions()` + re-attach | M | Med | After an app window reload the PTYs may still be alive but the app's in-memory registry is gone, with no way to enumerate or re-adopt them. Term Coder had to persist worktree metadata to `scopedData` precisely because sessions could not be recovered. |
| `terminal` in background tasks, or persistent sessions | L | High | Phase 3 of the native-surfaces plan explicitly refuses `terminal` in headless runs. Reasonable for arbitrary apps, but it means **closing an orchestrator's window abandons live coding agents mid-task** — a structural limit for this app class. Needs its own design + owner sign-off; likely a "persistent session" concept rather than blanket headless terminal access. |
| Documented settle guarantee for `terminal.exec` | S | Low | When a permission prompt goes unanswered the promise appears never to settle, so a tool call hangs indefinitely (the "running 6m 05s" chips). Either resolve `null` after a timeout or document the behavior so apps can bound it deliberately. A `terminal.requestPermission(['git','ls'])` up-front batch would also remove a lot of mid-flow stalls. |

---

## Verified — no change needed

**`files.listDir` / `files.watch` are present and behave as documented.** This was raised as a possible docs/runtime mismatch (Term Coder carried a stale comment claiming `files.listDir` does not exist, and shelled out to `ls -Ap` instead). Checked:

- `src/lib/appBridge.ts` — `listDir(path)` and `watch(path, cb, id)` / `unwatch(id)`, restricted to `pickFolder()` roots.
- `src/lib/appBridgeProxy.js` (lines ~395–408) — the proxy owns the watcher id and adapts the app-facing signature to `watch(path, cb)` returning a synchronous unsubscribe, exactly as the AI guide documents.

No ChatOSS work required; the stale claim was the app's. Recorded here so it is not re-investigated.

---

## Definition of done

The test is not "the API exists" but **"the workarounds can be deleted."** When these land, an orchestrator app should be able to remove: a hand-rolled escape-sequence parser, a hand-rolled ANSI stripper, a prompt-glyph idle heuristic, a silence-timer turn-completion guess, a submit-verify-and-retry loop that scrapes the input box, per-tool hang timeouts, and a system-prompt state-injection block. Term Coder (`~/Documents/ChatOSS Apps/term-coder`, v1.12.0) contains one working instance of each and is the natural verification target: port it to the new APIs and confirm each workaround becomes dead code.

---

## Engineering discipline (mandatory for the executing task)

- **Branch-first** per `AGENTS.md` golden rule #1; `npx tsc --noEmit` green before building; **no `Co-Authored-By` trailer** (rule #5).
- **One phase at a time**, in order. Phase 1 is independently valuable — ship and owner-test it before starting Phase 2.
- **Terminal behavior cannot be verified in the browser.** These are PTY/WKWebView behaviors: build the packaged app, install to `/Applications`, and **STOP for owner testing** on each increment (roadmap discipline).
- **Verify against a real TUI, not a mock.** The failure modes here are specific to real CLIs (paste heuristics, chrome below the input box). Drive an actual `claude` and an actual `codex` session; a stub terminal will happily pass a broken implementation. A fake Ink-style TUI is still useful as a regression harness for the paste/Enter case, but it is not sufficient evidence.
- **Do not break `getOutput()`/`write()`.** Every existing `.aip` uses them; these are additive.
- **Keep docs current** as each lands: `src/docs/aiGuide.ts`, `src/docs/DocsSection.tsx`, and the Create agent's platform hint in `src/code/projectContext.ts` (`AIP_PLATFORM_HINT`). An API an app author can't discover isn't shipped.

## Reference points in the code

- Rust PTY (app sessions): `src-tauri/src/pty.rs` — `terminal_spawn` (~256), `terminal_write` (~372), `terminal_resize` (~385), `terminal_kill` (~409), `AppPtyRegistry`. Register new commands in `generate_handler!` (`src-tauri/src/main.rs`).
- Host terminal API: `src/lib/terminalApi.ts` — `AppTerminalSession` (~54), `spawnTerminalSession` (~213), the `outputBuffer` accumulator + `MAX_BUFFER = 65536` (~260), `getOutput` (~309).
- Bridge + proxy: `src/lib/appBridge.ts`, `src/lib/appBridgeProxy.js`.
- Chat engine: `src/lib/chatApi.ts` — the tool loop (unbounded since 2026-08-13; `MAX_TOOL_ROUNDS` removed), `runTurn`, internal `role: 'tool'` messages.
- xterm assets injected into the app iframe: `src/lib/terminalAssets.ts`. Host-side xterm usage: `src/code/Terminal.tsx`.
- Capability recipe + discipline this plan inherits: `docs/native-surfaces-roadmap.md`.
