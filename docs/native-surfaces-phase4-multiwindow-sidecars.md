# Phase 4 — Multiple synced windows + sidecar binaries (design for sign-off)

**Status:** ✅ **SIGNED OFF by the owner (2026-07-23) — "i approve of your recommendations."** All seven §Open-decisions resolve to the recommended answers: full-shell windows; v1 sync fidelity = save-boundary invalidation (streams live in origin window only); multi-Code-project support deferred (ProjectRoot per-window still lands as substrate); leader promotion on next launch only; embeds leader-window-only in v1; sidecars = first-party bundled+notarized only (no `.aip` binaries; WASM is the future path); sidecar build deferred until a first concrete helper exists. Build proceeds in the §A4 increment order, each owner-tested.
**Companion to:** [`native-surfaces-roadmap.md`](./native-surfaces-roadmap.md) (Phase 4 row) + the Phase 0 trust model. Grounded in a full code investigation (file:line refs throughout).

**Progress (2026-07-23):** Increments ① (New Window + leader election + quit handshake), ② (content-domain event-bus invalidation + baseline reseed) and ③ (singleton-store broadcasts) are BUILT — every SQLite content store (chat/kanban/code/create/models/connect/auto conversations, kanban boards+folders, chat folders, automations, background-task state) now broadcasts a `content-changed` event after its dirty-diff commit settles and reconciles inbound writes with a baseline reseed, and the notify()-seam singletons (approval grants+trust, global data, global tools, app registry, external apps, MCP connections) broadcast a `singleton-changed` event and reload from SQLite (or, for MCP, re-read `mcp-connections.json`) on receipt. The in-app updater's `relaunchApp()` now restarts via the Rust `restart_app` command (the same per-window flush handshake as ⌘Q) so a relaunch can't cut off a pending write or let a stale window win. Remaining: increment ④ (per-window ProjectRoot + embed guard + single update-owner) and ⑤ (test plan).

**Update (2026-09-11):** the MCP connections previously rode NO bus — a server added in one window (Connect page or the gauge's Manage-tools toggle) stayed invisible in every other window until a relaunch. They now ride increment ③'s `singleton-changed` bus as store `'mcp'`: `lib/mcpRuntime.ts` persists, then broadcasts; every other window re-reads the file and reconciles its own runtime (adopting/removing connections, opening or closing its own sessions) so `useMcpServers()`/`useMcpTools()` update live. Pin: `src/lib/mcpCrossWindowSync.test.ts`.

---

## Part A — Multiple synced ChatOSS windows (owner request)

### A1. The problem

The owner wants ChatOSS open in **several OS windows at once** — e.g. Code in one, Kanban in another, on separate macOS Spaces — **with state kept in sync**. Today the entire app is ONE WebviewWindow ("main", `tauri.conf.json`); every store, engine, and scheduler is a module singleton inside that webview's JS context.

### A2. What actually breaks with a second window (the honest list)

A second window = a second webview = a **fully separate JS world**. The investigation found no cross-window primitive anywhere in the codebase today. The top hazards:

1. 🔴 **Content clobber (data loss).** The SQLite dirty-diff saver (`db.ts` `baselines`/`commitDomain`) diffs by object identity per window and writes WHOLE objects. Window B holding a stale copy of a conversation will re-upsert it over Window A's newer write the next time B touches it; a delete in A can be resurrected by B. Silent last-writer-wins at whole-object granularity.
2. 🔴 **Scheduler double-fire ×2.** Both the Auto scheduler (`auto/useAutomations.ts`) and the background-task scheduler (`lib/useBackgroundTasks.ts`) run a 30s interval per window. Two windows = duplicate agent runs / concurrent headless runs of the same task, racing consent prompts, and `nextRunAt`/`runs` row ping-pong. (Phase 3's "runs serialized" guarantee is per-window.)
3. 🔴 **Quit-flush ack race.** `flush_before_quit` (`main.rs`) broadcasts `app-will-quit` to all windows but waits on ONE ack — the first window's ack lets the process exit while the second window's SQLite flush is mid-write → lost writes. Worse, ANY window's close currently runs the process-wide teardown (`pty::kill_all`, `mcp::shutdown_all`) and arms the global quit state.
   > **Resolved (persistent terminals, 2026):** the per-window ack set landed in increment ①, and window close no longer runs ANY process teardown — closing the LAST window now flushes just that window, destroys it, and keeps the process running (macOS convention; `RunEvent::Reopen` reopens a window on Dock click). PTY sessions therefore survive window close, and their metadata + output history are persisted in SQLite (`terminal_sessions`/`terminal_output`, `pty.rs` `list_terminal_sessions`/`attach_terminal_session`/`kill_terminal_session`) so they survive a full restart too. Only a real quit (⌘Q / menu Quit → `flush_before_quit`) still runs `pty::kill_all` + `mcp::shutdown_all`.
4. 🔴 **`ProjectRoot` is process-global** (`main.rs` `.manage()`): two Code windows on different projects would aim file/git ops at whichever window set it last.
5. **New windows have no IPC at all** until `src-tauri/capabilities/default.capabilities.json` widens `"windows": ["main"]` to a glob — deliberate today (embedded/pop-out webviews must stay IPC-less), trivial to widen for real shell windows.
6. **Embedded native webviews are hard-bound to the "main" window** (`embed_webview` → `get_window("main")`; the bridge's rect math is main-window-relative). A `webview`-embed app in a second window would paint its native child in the WRONG window.
7. **Divergent singletons**: grants/trust (a capability disabled in window A stays enabled in B — security-relevant), global tools/data, MCP/PTY JS-vs-Rust ownership, double update-download + relaunch race. localStorage shares a backing file but does NOT propagate live between webviews.

### A3. Architecture options

- **(i) SQLite-as-truth + event-bus invalidation** ⭐ — each window keeps its stores + savers; after a commit the writer broadcasts `content-changed {domain, ids}`; other windows reload those rows and **reseed their baselines with the same reference** (so their savers can't re-clobber). Streaming mirrors at the existing ~1/sec throttle boundary, not per-token. Residual: concurrent SAME-object edits still race (mitigated: the whole point is different sections per window). **Sizing: L.**
- **(ii) Primary-owns-writes (secondaries RPC mutations to the leader)** — eliminates the clobber class entirely, but every persisting setState across App.tsx + all engines must route through an RPC seam, and streams must run in (or forward from) the leader. **Sizing: XL.** Right endgame if concurrent same-doc editing ever matters; wrong v1.
- **(iii) CRDT/state broadcast** — per-field merge for a workload with no concurrent-edit semantics to preserve. Rewrites persistence for negative ROI. **Rejected.**

**Mandatory substrate regardless of option (fixes hazards 2–5): "leader election".** The `main`-labelled window is the leader; secondaries disable the Auto + background schedulers and the update poller; the quit handshake becomes a per-window ack set and window close NEVER quits the process (a secondary's close just closes it; the last window's close keeps the app running — persistent terminals depend on this); `ProjectRoot` becomes per-window-label. **Sizing: M.**

### A4. Recommendation — v1 cut

**Full-shell windows + leader election + option (i) invalidation**, deferring per-token stream mirroring and same-doc concurrency:

1. **⌘N "New Window"** menu item → `WebviewWindowBuilder` (label `main-2`, …), same decorum/titlebar options; widen the capabilities glob.
2. **Leader election + lifecycle fixes** (the M-sized substrate above).
3. **Event-bus invalidation** for the content domains + the singleton stores that already have `notify()` seams (grants/trust, global tools/data, registry, external apps).
4. **Per-window view state stays per-window** (section, active board, pane widths) — that's the point of multiple windows.
5. **v1 limits, documented honestly:** a live stream renders live only in its origin window (others catch up at save-throttle boundaries); `webview`-EMBED apps are leader-window-only in v1 (secondaries refuse with a clear error; pop-out `webview.open` works everywhere); concurrent edits of the same object are last-writer-wins.

**Implementation order (each increment owner-tested):** ① New Window + capabilities + decorum + leader election + quit-handshake fix (no sync yet — divergence documented) → ② content-domain invalidation + baseline reseed → ③ singleton-store broadcasts (grants first: security) → ④ per-window ProjectRoot + embed guard + single update-owner → ⑤ selftest/manual test plan.

## Part B — Sidecar binaries

### B1. Reality check

Nothing is configured today (`externalBin` absent; shell scope is open-URL only). ChatOSS already executes arbitrary native code behind the `terminal` capability (`exec_command`, PTY) — so sidecars add **packaging, signing, and Gatekeeper**, not a new privilege class. The hard wall: a binary inside a downloaded `.aip` is NOT covered by the app's notarization → Gatekeeper blocks it, and "fixing" that means stripping quarantine (a compromise vector) or forcing creators into Apple developer accounts — **directly violating the closing creator-simplicity gate**.

### B2. Recommendation

- **v1 = first-party sidecars only:** helpers ship INSIDE `ChatOSS.app` via `externalBin`, signed + notarized on the existing release path (each nested Mach-O hardened + timestamped; per-arch). `.aip` apps reach them through a new **`sidecar` capability**: registry entry `prompt`-gated, `risk: high`, added to `TRUST_EXCLUDED` (terminal-tier consent — even trusted apps re-consent), manifest declares WHICH vetted helper(s) by name (allowlist-in-Rust, the webview/httpAllowlist pattern).
- **No arbitrary binaries inside downloaded `.aip`s** — the only shape that preserves "creators ship a zip of HTML/CSS/JS, no notarization". If per-app native compute is ever truly needed, the path is **WASM** (runs in the existing sandbox, no Gatekeeper), a separate future design.
- **Defer building B entirely until a concrete first helper exists** — shipping sidecar plumbing with no consumer inflates every user's auto-update for nothing. Recommendation: sign off the SHAPE now, build on first real need.

## Open decisions — please confirm before any code

1. **A: scope** — full-shell windows (recommended) vs a lighter single-section pop-out? ✅/✏️
2. **A: sync fidelity** — accept v1 where streams render live only in their origin window and cross-window updates land at save boundaries (~1s), with same-object concurrent edits last-writer-wins? ✅/✏️
3. **A: multiple Code windows on different projects** in v1 (drives the per-window ProjectRoot work), or defer? ✅/✏️
4. **A: leader UX** — if the leader window closes while others remain, v1 promotes silently on next launch only (schedulers pause until then) vs live re-election now? Recommended: silent, defer live re-election. ✅/✏️
5. **A: embed limitation** — `webview`-embed apps leader-window-only in v1 (clear refusal in secondaries)? ✅/✏️
6. **B: boundary** — first-party bundled+notarized sidecars only; arbitrary `.aip` binaries ruled out (WASM as the future path)? ✅/✏️
7. **B: timing** — sign off the shape now, build only when a first concrete helper is needed? ✅/✏️

**Not in scope for Phase 4:** per-token cross-window stream mirroring, CRDT/collaborative editing, un-notarized third-party binaries, Windows/Linux multi-window QA beyond compile-level sanity (macOS is the tested platform today).
