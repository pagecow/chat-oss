# Postmortem — the two-day OpenCode terminal freeze (Sep 1–2, 2026)

> **Purpose:** the backstory and reference document for the engine-improvement backlog on the
> *Claude Code Fable 5.1 study* board (cards 1–13). **Read this before starting any card.** It
> records the bug, the root cause, every theory tried — **including the wrong ones, so nobody
> re-derives them** — the evidence that settled each question, the environment gotchas that cost
> hours, and where the full transcripts live.
>
> **Status:** the bug is FIXED and shipped (v1.15.3, commit 131d67e + bump 59f6787). This doc is
> context for future work, not an open incident.

---

## TL;DR

- **Symptom:** every OpenCode terminal in ChatOSS — Launch cards *and* the built-in Code
  terminal — showed only `chatoss: launching …` and never painted the TUI. Claude Code and Codex
  were fine. The backend was healthy the whole time: the CLI booted and worked, and Rust
  captured its full output to disk.
- **Root cause:** a **bundler defect**, not a terminal bug. Vite's default production target
  (es2020/safari14) made esbuild lower xterm.js 6's inline `let r; (…)(r ||= {})` enum to
  `r || (r = {})`; esbuild's minifier then treated `let r` as a write-only dead store, dropped
  the declaration, and emitted `(void 0 || (r = {}))` — an assignment to an **undeclared**
  variable, which throws `ReferenceError` in strict-mode ESM. That is the first statement of
  the handler for every DECRQM query (`CSI ? Ps $ p`). The exception escapes xterm's write
  loop, the write callback never fires, and the write queue is **wedged for the life of the
  terminal** — every later byte queues behind it.
- **Why only OpenCode:** it is the only supported CLI that sends DECRQM at startup (chunk 2 of
  its boot: `?1016$p ?2027$p ?2031$p ?2004$p ?2026$p … ?u`).
- **Why production only:** the dev server serves unminified, unlowered ESM. Dev, Node, and
  every browser repro that imported from the dev server were **structurally incapable** of
  reproducing it. Both xterm copies in the bundle (the DOM chunk and the headless one) carried
  the defect — which is why the card AND the orchestrator's mirror both went blind.
- **Why it took two days:** the app had no channel that surfaced the thrown exception; every
  verification path exercised a different program than the broken one; and the user was the only
  end-to-end verifier. The bug was named in **one probe run** once `window.addEventListener('error')`
  was armed inside a production build.
- **Fix:** `build.target: 'es2022'` in `vite.config.ts` + `scripts/check-bundle.mjs` failing the
  build if the broken shape ever returns. Verified inside production WKWebView.

## The four structural gaps the backlog addresses

1. **Silent failures.** No global error/rejection capture anywhere; xterm swallows write
   callbacks that never fire; sessions died with "exited immediately (code unknown)" and no kill
   attribution; an ad hoc kill-log had to be invented just to discover the app's own reaper
   tearing down live agents. → cards **1, 5**.
2. **Dev ≠ prod.** All 121 TS test files execute source via `tsx`; HeadlessTerminal has no
   renderer; the browser repro imported bare specifiers through the Vite dev server. Nothing
   executed the built artifact. → cards **2, 3, 4**.
3. **The user was the test runner.** Four releases shipped "verified" while the primary repro
   was still red; each was re-tested by hand. → cards **2, 7** (the symptom-verified rule).
4. **No durable investigation state.** Four models rotated through the bug (glm-5.3 →
   glm-5.3-flash → kimi-k3 → claude-fable-5-1) plus mid-turn provider outages and a 429;
   continuity depended on hand-written briefs; disproven theories were only recorded at the
   end. → cards **6, 8**.

## Timeline — what shipped, and what each round got wrong

(all on `main`; releases cut per AGENTS.md golden rules)

- **4328ff5** (local build, still v1.14.3) — bounded every PTY await (`raceTimeout` everywhere),
  descendant-tree kills (`kill_child_tree`), `spawn_blocking` for `app_search`, and a byte-exact
  fixture test of the wedged session. Correct hardening — did not touch the visible symptom.
- **d7ebac1** — self-healing screen reads (guarded listener steps, best-effort `screen()`,
  rebuild-from-Rust-truth), wrap-tolerant task verification, never re-paste into a demonstrably
  working CLI. Real bugs, really fixed — not the symptom.
- **v1.15.0** (ca9aec4 + 92d710d + 5dd481b) — the **paint watchdog** theory (xterm's render
  gates: IntersectionObserver pause, DEC-2026 synchronized output, stuck rAF). The gates are
  real, but this was **not** the cause of the original symptom — and the watchdog introduced
  its own bug: it judged terminals that could not paint (a backgrounded window: macOS suspends
  rAF while `document.hidden` stays false) and rebuilt healthy terminals in a loop. "The
  repair was the bug."
- **v1.15.1** (6bc9eb3) — in-viewport holder parking (harmless; kept), `NO_COLOR` removal +
  full ANSI palettes (introduced a light-mode regression: the brightWhite remap made OpenCode's
  light scheme unreadable — fixed in 1.15.3), one streaming `TextDecoder` per session,
  cursor-selected trust-dialog detection + **never-guess** (the old `?? 0` fallback had been
  pressing "No, exit" on Claude Code's trust dialog on every single spawn), "ask every time"
  beats a model-supplied `cli`, and blocked-but-alive agents are kept and handed to the
  orchestrator instead of killed.
- **v1.15.2** (9fe1bfe) — `makeFrameLiveness()`: the watchdog must prove an animation frame
  actually ran before judging the paint. Fixed the 1.15.0 false-positive class. Still not the
  original symptom.
- **v1.15.3** (131d67e + 59f6787) — **THE fix.** `build.target: 'es2022'` +
  `scripts/check-bundle.mjs` (runs inside `npm run build`), light-theme ANSI 15 back to
  `#ffffff`, composer footer wraps instead of overlapping. Verified in a production build in
  WKWebView: every DECRQM query answers (the full burst → 5 replies), and LaunchPanel's real
  card paints OpenCode through boot → task → idle. Released, mirrored to the public channel,
  installed.

## Disproven theories — do not re-derive

- **"The paste never reaches the PTY"** — disproven day one: the persisted blobs held the full
  TUI; later probes showed every chunk reaching JS.
- **"The headless mirror is blind / screen reads wedge"** — the mirror WAS wedging, but for the
  same bundler reason as the DOM xterm; hardening the JS feed couldn't fix the bundle.
- **"Off-screen holder parking (`left:-10000px`) pauses the renderer"** — the gate is real and
  the in-viewport `opacity:0` fix shipped, but it was **not** the cause of this symptom.
- **"The paint watchdog / render gates cause it"** — real gates, wrong diagnosis; the watchdog
  itself became a bug until frame-liveness landed.
- **"xterm 6 uses a canvas text renderer, so `.xterm-rows` is the wrong element"** — wrong:
  `createElement("canvas")` in the bundle is char measurement + color parsing; the DOM renderer
  is live and `.xterm-rows` is the right element. It was being read at the wrong **time**.
- **"It's a PTY / portable-pty / decode / emulation problem"** — all disproven by direct
  capture: a real portable-pty run of `chatoss launch opencode` (direct, login-shell, with
  query-reply simulation, and through the model picker) always produced banner + `?1049h` + the
  full TUI; the app's own HeadlessTerminal rendered those captures perfectly.

## Patterns worth institutionalizing

1. **Observe before theorize** — instrument the failure signal before building theories. (card 1)
2. **Differential-test against a known-good reference** the moment the user names one. (card 12)
3. **Captures → fixtures** — every hard bug leaves a byte-exact regression test behind. (card 4)
4. **Known-bad-shape build guards** — `check-bundle.mjs` is the template. (card 9)
5. **Quiescence-proof for any self-repair**, plus a kill switch. (card 7)
6. **Surface, don't silently repair** — verdicts with reasons, blocked agents handed off with ids. (card 7)
7. **Never guess destructive-adjacent actions** — positive identification or surface it. (card 7)
8. **Ledger your dead ends** — a live hypotheses table, not a postmortem. (card 6)
9. **Triage protocol** — elicit build/launch mode, other surfaces, working reference, and exact
   visible state in the FIRST response to any bug report. (card 13)

## Environment gotchas (each one cost time — cheat sheet)

- macOS has **no `setsid`**; `nohup … &` is enough.
- Webview `console.log` **never reaches** `tauri dev` stdout.
- The `write_file` Tauri command is **confined to an open project root** — a probe can't write
  `/tmp` through it. To report from inside the webview, **spawn a spare PTY**:
  `/bin/sh -c 'printf %s "$1" > /tmp/chatoss-pty-probe.log' '_' "<text>"`.
- React **StrictMode** double-mounts effects in dev; a probe guard that clears its timer on
  cleanup never runs. Use a window flag and don't clear on cleanup.
- The **useCodeChat reaper** disposes terminal agents whose `conversationId` isn't a real
  conversation — diagnostics probes get killed in <1s unless they use real ids (card 7(g)
  fixes this properly with a reaper-exempt diagnostics id).
- macOS suspends `requestAnimationFrame` for **non-frontmost** windows while `document.hidden`
  stays **false**.
- A fresh `tauri dev` needs port **5173** free (kill stale Vite first).
- `xcrun notarytool --keychain-profile` fails from backgrounded shells — pass explicit creds;
  stage the password to a `0600` scratch file and delete it after use.
- macOS PTY reads cap at **1024 bytes** — multi-byte UTF-8 splits across chunks (why the
  per-session streaming `TextDecoder` exists).
- CLI vendors ship updates mid-hunt: opencode went **1.18.25 → 1.18.26** during this one;
  re-capture fixtures when behavior drifts.
- The `chatoss: launching …` banner lives in the terminal's **normal buffer** (it's the
  launcher's stdout) while the CLIs paint into the **alternate buffer** — a card still showing
  the banner means the alt-screen switch never processed. A useful diagnostic tell.

## Evidence stores — where the truth lives

- **ChatOSS's own DB** (open read-only; **SNAPSHOT before reading** — the running app rewrites
  rows): `~/Library/Application Support/com.chatoss.desktop/chatoss.db` — `items`/`messages`
  (conversations), `terminal_sessions` + `terminal_output_files`; chunk blobs at
  `…/blobs/terminal-<id>` (base64, one PTY read per line, trimmed to a keep-window).
- **OpenCode's own log:** `~/.local/share/opencode/log/opencode.log` — proved the agent had
  booted and was mid-task (94 tool steps) while its card looked dead.
- **Full session transcript (with thinking):**
  `~/.claude/projects/-Users-example-user-Documents-chat-oss-projects-chat-oss/16ba02dd-55ae-4179-b3c6-43dfd7062496.jsonl` (~10 MB).
  🔴 **This file contains the Apple notarization app-specific password** (two `ps` env dumps).
  **Do NOT `cat`/`grep` it into new transcripts.** A redacted Markdown render exists at
  `~/Desktop/chatoss-launch-debugging-transcript.md` (~1 MB) — use that one.
- **Shipped code from the hunt:** `vite.config.ts` (`build.target` + the full comment),
  `scripts/check-bundle.mjs`, `src/lib/terminalPaintDom.ts` (`makeFrameLiveness`,
  `ungateRenderer`), `src/lib/terminalPaint.ts` (the repair ladder),
  `src/lib/launchTrust.ts` (+ test), `src/lib/terminalPromptDetect.ts` (the `select` kind +
  `buildPromptAnswer`), `src/lib/terminalApi.ts` (`makeChunkDecoder`),
  `src/code/useLaunchTerminals.ts`, `src/code/useCodeSession.ts`,
  `src/code/turn/launchHandlers.ts`, `src/code/code.css`, `src-tauri/src/pty.rs`
  (`kill_child_tree`), `src-tauri/src/launch.rs`, and the v1.15.1/2/3 entries in `AGENTS.md`.

## The backlog (board: *Claude Code Fable 5.1 study* → To Do)

1. P1 — Always-on webview error capture + queryable debug log
2. P1 — Packaged-app self-test mode (`--self-test`) gating releases
3. P1 — Production-parity repro harness (built bundle via `vite preview`, not the dev server)
4. P1 — Golden CLI boot-stream fixtures + built-bundle smoke test in CI
5. P2 — Terminal diagnostics for agents: session stats, write-ack watchdog, kill attribution
6. P2 — Debugging runbook + live debug ledger for multi-agent/multi-model hunts
7. P2 — New engine rules (symptom-verified ≠ component-verified, arm errors first, prod/dev
   bisect first, quiescence-proof self-repair, never-guess destructive answers, reaper-safe probes)
8. P2 — Durable execution in the code engine: background tasks, monitors, scratchpad, memory
9. P3 — Lint guards: unraced awaits; spawn_blocking for blocking async commands
10. P3 — Secret hygiene: auto-redact secrets from tool results and transcripts
11. P3 — Open Launch follow-ups: model+effort picker; batch-spawn single ask
12. P2 — Differential testing: diff against a user-named working reference early
13. P2 — Bug-report triage protocol: elicit the decisive clues up front

## Rules for anyone working these cards

- **Read `AGENTS.md` first** — its golden rules (including the build/deploy discipline and the
  v1.15.x entries) are law.
- **Verify in the failing environment.** "Component-verified" is not "fixed": a fix counts only
  when the primary repro passes **where it failed** (the built/packaged app). A green dev
  harness plus green unit tests prove nothing about prod-only bug classes.
- **Do not re-litigate the disproven theories** above — they cost two days the first time.
- **Don't regress the shipped guards:** `npm run build` must keep passing `scripts/check-bundle.mjs`;
  the full TS suite (121 files) and the Rust tests must stay green.
- **Secret hygiene:** never paste `ps eww`-style env dumps, the raw JSONL, or credentials into
  transcripts or code. (Card 10 makes this automatic.)
- **Record new lessons as you go** — update `AGENTS.md`/memory as part of finishing each card,
  not as a postmortem.

---

## Backlog status — 2026-09-05 implementation wave

Cards 1, 3–10, 12, 13 are implemented, merged, and verified on `main`: npm test 137/137, cargo test green, `npm run build` green including the new pipeline guards, and the prod-parity harness 12/12 fixtures against the BUILT bundle — including the original `opencode-wedged-session` repro, now painting with all DECRQM replies and zero window errors. Cards 3+4, 8, and 9 needed hand-landing: the engine's parallel worktree merges hit single-file additive conflicts (the parallel-wave failure class — now recorded in AGENTS.md). All 13 cards are now complete. Card 11 landed in one pass. Card 2 took three agent attempts: two died mid-edit in the 5.2k-line main.rs leaving cargo broken (the orchestrator un-broke the tree directly), and a worktree node_modules symlink blocked the final merge — both gotchas are recorded in AGENTS.md. End-to-end verification against the freshly built release binary PASSED: all three installed CLIs spawn through the real launch pipeline (paint + task delivery + zero captured errors), all 12 golden fixtures replay with the wedged-session DECRQM probe answered, exit 0 via scripts/run-self-test.sh — which now gates RELEASE.md. Card 14 is implemented: the launch CLI id is normalized to the binary name (`claude`, so id == binary everywhere — catalog, `chatoss launch` arg parsing, the Rust launch server + picker, Settings' stored choice via a read-time alias migration, launch tools/handlers, the self-test's CLI ids), with `claude-code` kept working as an accepted alias everywhere an id can be typed or was stored; `src/lib/launchCliIdInvariant.test.ts` + launch.rs's `every_launch_target_id_is_its_binary_name` pin the id == binary invariant so it cannot drift again. The packaged self-test re-ran green end-to-end after the rename — after its gate caught its first real regression: the INSTALLED `chatoss` CLI (symlinked into the old ChatOSS.app via /usr/local/bin/chatoss) rejected the new `claude` id with "Unknown target", a version skew between the built app and the installed CLI; refreshing the installed CLI from the fresh build fixed it, and the gotcha is recorded in AGENTS.md (refresh the installed CLI after any launch-id change).

**2026-09-02 — pre-release review pass.** Before shipping the wave above, a six-area review (the self-test gate itself, secret redaction, cross-platform spawn safety, lint-guard coverage, Rust db/PTY invariants, launch-server hardening) found and fixed real bugs rather than rubber-stamping the wave: the packaged self-test gate was itself VACUOUS — it spawned at 80×24 and counted the launcher's own `chatoss: launching …` banner as a painted boot and the tty's cooked-mode echo of a pasted task as delivery, so every CLI "passed" in well under a second, before it had emitted a byte (see AGENTS.md's self-test entries for the hardening); the secret redactor (`src/lib/redact.ts`, card 10) was corrupting ordinary source code in tool results, redacting expressions like `const token = nextToken();`, fixed with a code-shape control; a `windows-check.yml` dispatch on this wave's changes caught a real Windows compile break that a browser-infra step failure had been masking, so that workflow now runs `cargo test` before its prod-parity smoke test; and running the gate against an already-open ChatOSS was clobbering the running app's `launch-server.json` port file, breaking `chatoss launch` until the app was restarted (now isolated under a self-test-only data dir, `CHATOSS_DATA_DIR=<app-data>/self-test-data`). The release shipped as **v1.16.0** (the version bump landed in the same release).

### Open follow-ups (2026-09-02 review)

Confirmed gaps, not yet done:

- `cancel_background_task` tool (`run_command`'s background option has no cancel path yet) + cleanup of its tasks/monitors when a conversation is deleted.
- Convert the remaining sync DB Tauri commands to async (`pty_write`'s activity stamp, `terminal_session_stats`, secrets, `drive_backup`'s sync entry points) — each can freeze the main-thread UI behind a busy db, same class `debug.rs` was just fixed for.
- Evict finished background tasks/monitors from memory (they currently accumulate for the life of the session).
- `BackgroundExecRegistry` (Rust) has the same unbounded-growth shape.
- `SelfTestApp.tsx`'s hardcoded dark palette (diagnostics-only surface, but inconsistent with the app's light-default rule).
- `scripts/capture-cli-boot.py` is macOS/Linux-only (Python's PTY primitives are POSIX-only) — recapturing golden fixtures on Windows needs a different tool.
- The in-app fixture replay was removed from the packaged self-test (a background-launched WKWebView throttles the timers it depends on, so a real gate run starved on the first fixture past the 10-minute watchdog) — the golden-fixture regression net is now `scripts/prod-parity-repro.mjs` + `src/lib/cliBootFixtures.test.ts` only.