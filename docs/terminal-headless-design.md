# Terminal in headless/background runs — design (IMPLEMENTED)

**Status:** owner-approved and implemented. The plan doc
(agent-orchestration-apis-plan.md Phase 5) flags this High risk: "closing an
orchestrator's window abandons live coding agents mid-task — a structural limit
for this app class."

## The problem

Today the bridge refuses `terminal` in headless runs (background tasks, closed
windows): `terminal.exec`/`spawn` resolve `null` when `headless` is true. The
reason is the trust model — a per-command consent prompt from an invisible run
has no context the user can judge.

But the vision (Code/Create as .aip apps, orchestrators like Term Coder) needs
closed apps to keep running agents. Two distinct gaps:

1. **Headless execution** — a background task (or a closed app's headless mount)
   cannot run ANY terminal command today.
2. **Session lifetime** — window close already keeps PTYs alive (macOS), but a
   full app QUIT kills every session (`kill_all_app_ptys` in the quit flush).

## The design (complete version, no v1)

### 1. Headless terminal = declared prefixes only

Card P1.4 just landed manifest-declared command prefixes approved at
install/update. That is the consent mechanism headless runs need:

- **Declared prefix** → runs headless, no prompt. The user already approved
  exactly this command set on the install/update screen.
- **Undeclared prefix** → auto-denied with a clear error (no prompt is possible
  with no window; the settle guarantee resolves the call as `null`). The app
  sees "command prefix not declared for headless runs" and can surface it to
  the user when the app is next open.
- **No declared prefixes at all** → the app gets NO headless terminal (same as
  today). Declaring prefixes is opt-in.

This keeps the trust model intact: nothing runs unattended that wasn't
explicitly disclosed and approved at install.

### 2. Sessions survive window close (already true) AND app quit (new)

- Window close: PTYs already keep running (main.rs no longer kills on window
  close). No change.
- App quit: today `kill_all_app_ptys` kills everything. The design change:
  sessions spawned by apps with the `background` capability (or a new
  `persistentTerminal` manifest flag) are NOT killed on quit — they keep
  running as long as the OS process lives, exactly like the existing
  persistent-session model, and the app re-attaches on next launch via
  `listSessions`/`reattachSession` (already built).
- Safety valve: the quit flush still kills sessions of apps WITHOUT the flag
  (default behavior unchanged), and the OS-level "kill all" remains available
  in the Activity view.

### 3. What the app can do headless

A headless mount (background task) with declared prefixes can:
- `terminal.exec` declared commands (one-shot, captured).
- `terminal.spawn` declared commands (persistent PTY) — the session streams to
  the persisted log; the app reads it back via `attachSession`/`getOutput` when
  it next runs, and `isWaitingForInput`/`getScreen` work headless too (they're
  host-side observations, no window needed).
- Drive the session (write/key/paste) — the PTY is host-side; the app's
  headless JS can drive it during the background task's lifetime.

## Decision points for the owner

1. **Allow headless terminal at all?** → APPROVED: YES, declared-prefixes-only.
2. **Quit behavior:** → APPROVED: keep sessions alive on quit for flagged apps.
3. **Flag shape:** → APPROVED: reuse the `background` capability as the opt-in.

## Implementation (done)

- `appBridge.ts`: the `headless` refusal in `terminal.exec`/`spawn` and
  `process.spawn` is replaced with the declared-prefix check (undeclared →
  auto-denied with a clear error string).
- `main.rs` quit flush: `kill_all_app_ptys` skips sessions whose app has the
  `background` capability (`keep_on_quit` in the spawn request) — they keep
  running and re-attach on next launch via the persisted sessions list.
- Docs: aiGuide + DocsSection + the Create agent's platform hint.
