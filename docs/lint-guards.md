# Pipeline guards — lint rules the build enforces

Two defect classes from the two-day OpenCode terminal freeze
([docs/opencode-terminal-freeze-postmortem.md](./opencode-terminal-freeze-postmortem.md))
were each fixed by hand more than once, and each came back when a later change
reintroduced the shape. These guards make the shapes fail `npm run build`, so
the rule stops depending on a human remembering the war story.

Both are plain-Node scripts modeled on `scripts/check-bundle.mjs` (the
known-bad-shape guard from the v1.15.3 fix): no dependencies, no shell, run
the same on macOS/Windows/Linux, non-zero exit fails the build. They run FIRST
in the build chain — before `tsc` and `vite build` — because they scan source,
so a violation should fail fast, not after a minute of bundling.

Run them directly with `npm run guards` (both) or `node scripts/<name>.mjs`.

---

## 1. `scripts/check-unraced-invokes.mjs` — unbounded terminal/PTY IPC awaits

**The bug class (the v1.14.3 hang).** On 2026-09-01 a Launch spawn hung forever
on `await session.paste(task)`: the async Tauri command never delivered in the
packaged app while sync commands kept answering, nothing raced the await, the
turn sat on "starting opencode" for 20 minutes, and Stop was inert. An await of
terminal/PTY IPC with neither an abort race nor a deadline is an unbounded
await — a hang the user can only fix by quitting the app. The hunt fixed every
known site with `raceTimeout` (`src/lib/launchSubmit.ts`); the guard keeps new
code honest.

**What it scans.** Every non-test `.ts`/`.tsx` under `src/` for:

- a direct `await invoke(...)` in a terminal/PTY/session-path file, or with a
  terminal-family command (`'pty_*'`, `'terminal_*'`, `'agent_*'`) anywhere;
- `await` of a bridge function — the bridge SET is DERIVED at scan time
  (`deriveBridgeFns`) from `lib/pty.ts`'s live value exports (`ptySpawn`,
  `terminalWrite`, `agentExec`, `terminalSessionStats`, …) unioned with
  `lib/terminalApi.ts`'s IPC-facing exports (`spawn*`/`kill*`/`list*`/
  `attach*`/`reattach*`) and a hardcoded fallback list (for a fixture tree or
  checkout missing those files), so a brand-new bridge export is covered the
  moment it's added — no guard edit needed. An import alias
  (`listTerminalSessions as listTerminalSessionsBridge`) is resolved per
  file from the raw source, so renaming the import at the call site can never
  hide the await;
- `await <session>.<method>(...)` where the receiver is named `session` /
  `runtime.session` / `driver` and the method is an IPC-backed session-handle
  method (`paste`, `key`, `write`, `getScreen`, `answerPrompt`, …), in files
  that import the bridge or are terminal/launch paths;
- any of the above INSIDE `await Promise.all([...])` / `Promise.allSettled` /
  `Promise.any` — the gatherer awaits every element, so one unraced bridge or
  session call in the array is a violation even though the `Promise.all(...)`
  call itself is what's awaited. Elements already wrapped in
  `raceTimeout`/`raceAbort`/`Promise.race` are masked out first, so a mixed
  array (one raced element, one bare) flags only the bare one.

Every `await` keyword on a line is inspected independently (two unraced calls
on one line both get flagged), and an `await` whose operand starts on a later
line (`await\n    terminalWrite(id, data)`) is still followed to its callee.

**How to satisfy it.** Wrap the await in the codebase's bounding conventions —
`raceTimeout(work, ms, signal?)` or `Promise.race` with a deadline — and handle
the `TIMED_OUT` / `ABORTED` sentinels by surfacing a reportable error (see
`useLaunchTerminals.ts`'s spawn block or `terminalApi.ts`'s
`SPAWN_TIMEOUT_MS` block for the canonical shape). These are NOT violations:

- `await raceTimeout(...)` / `await raceAbort(...)` / `await Promise.race(...)`
  — the awaited expression IS the racer;
- fire-and-forget calls (`void ptyKill(id)`) — nothing waits, nothing hangs;
- returning the promise without awaiting (`return invoke(...)`,
  `write: (d) => terminalWrite(id, d)`) — the bounding happens at the caller
  that awaits.

**The escape hatch (use it rarely).** An await that is genuinely bounded
ELSEWHERE may carry an inline exemption on the same line or up to 3 lines above:

```ts
// unraced-invoke: exempt — bounded server-side, abort-raced.
return await agentExec({ command, timeoutMs, execId });  // + agentKill(execId) on the turn's AbortSignal
```

The marker MUST carry a reason after the dash (em dash, en dash, or hyphen,
then a non-space character) — a bare `// unraced-invoke: exempt` with nothing
after it is rejected and the site stays flagged. The bar for the reason: the
invoke resolves on its own (a Rust-side deadline kills the child and resolves
the command) AND the turn's abort cancels it (the `agentKill` pattern). Never
exempt a PTY write loop — race it. The reason text is read by reviewers, not
the guard; make it explain WHERE the bound lives. Current exemptions:
`useCodeChat.ts`'s two `agentExec` sites, and `terminalPromptDetect.ts`'s
driver sends (bounded by the `raceTimeout` wrapper in `terminalApi.ts`'s
`answerPrompt` — that module must stay dependency-free, so the race lives at
the boundary that can import `launchSubmit`).

## 2. `scripts/check-async-blocking.mjs` — blocking work in async commands

**The bug class (the v1.9.14 launch freeze, hit again by `app_search`).**
Tauri runs `async fn` commands on the tokio worker pool, which is only a
handful of threads. Blocking work there — recursive directory walks, git child
processes, SQLite, `VACUUM INTO`, DNS — starves EVERY other async command: the
freeze was 11–14 simultaneous git calls, and the second hit was a slow
`app_search` walk starving `terminal_paste`, which is the exact shape of the
2026-09-01 hang (sync commands answered, the async paste never landed). Both
fixes used `tauri::async_runtime::spawn_blocking` (`git_blocking`,
`app_search`, `exec_command`, `pty.rs`'s key/paste/agent_exec); the guard keeps
new commands honest.

**What it scans.** Every `async fn` marked `#[tauri::command]` under
`src-tauri/src/` for:

- direct blocking calls: `fs::*` / `std::fs::*`, `File::open`/`File::create`,
  `.read_to_string`/`.read_to_end`/`.write_all`, `Command::new`,
  `std::process::Command`, `thread::sleep`, `canonicalize`, `to_socket_addrs`,
  socket connects/binds, `io::copy`, and the rusqlite shapes
  `Connection::open`/`open_in_memory`/`open_with_flags`, `.execute_batch(`,
  `.busy_timeout(`, and `VACUUM` (matched inside string literals too — SQL
  text handed to `.execute(...)` is still SQLite work). `tokio::fs::*` is
  async and deliberately NOT matched. The process token is narrow ON PURPOSE:
  it matches process SPAWNING only — `std::process::exit` and
  `std::process::id` touch neither disk, network, nor a child process, so
  they are not blocking and must not match (a bare `std::process::` token
  used to false-positive on `self_test.rs`'s post-shutdown `exit(1)`, which
  runs after its own work already finished inside `spawn_blocking`);
- calls to a helper that does blocking work — including transitively, across
  files (the `app_search` shape: the command is clean, `search_roots` walks;
  the `with_db` shape: the command is clean, the funnel opens/queries SQLite).

Classification (which fns are blocking helpers, which async fns are clean
funnels vs. blocking themselves) runs to a FIXED POINT: discovered files are
sorted before scanning, and the classification pass repeats — each round
threading its running answer through every file in that fixed order — until
the three sets (blocking helpers, clean async fns, blocking async fns) stop
changing, capped at 8 rounds. A multi-hop chain (a command awaits a helper
that awaits another helper that does the actual blocking call) can need one
round per hop to propagate, in EITHER direction, so the result never depends
on which order the directory walk or the file names happen to sort in — an
`a → b → c` chain and the identical chain renamed `z → y → x` are flagged the
same way. Within a round, an async fn found to call a blocking helper is
moved OUT of the clean set the moment it's added to the blocking set — clean
is not a one-way ratchet, it has to be able to shrink as evidence comes in.
`#[cfg(test)]` modules and fns are blanked out of the scan entirely (found by
brace-matching the body after the attribute), so a test helper that happens
to share a name with a real, non-blocking helper (`key`, `paste`, `connect`,
…) can never poison the blocking-helper set by name.

**How to satisfy it.** Move the work onto the blocking pool:

```rust
tauri::async_runtime::spawn_blocking(move || {
    // all the fs / child-process / SQLite work
})
.await
.map_err(|e| format!("... task failed: {}", e))?
```

or through an existing funnel — `git_blocking`, `db::with_db`, `with_app_db` —
whose own spawn_blocking makes the whole call extent compliant. Brief std
`Mutex` `.lock()`s on local state are deliberately NOT flagged (they're the
codebase's standard state pattern). Sync commands (no `async`) are out of
scope by design: Tauri runs them off the tokio workers, so they cannot starve
the async runtime.

**The escape hatch.** Same shape, for a call that is provably non-blocking:

```rust
// async-blocking: exempt — notify's watcher enum here never touches the disk.
```

(marker on the same line or up to 3 lines above, on the RAW line — the guard
checks exemptions against the original source, not the comment-stripped scan).
Same required-reason rule as the unraced-invoke guard: the marker MUST carry
a reason after the dash (em dash, en dash, or hyphen, then a non-space
character) — a bare `// async-blocking: exempt` with nothing after it is
rejected and the site stays flagged.

---

## Adding a new pipeline guard — the check-bundle pattern

`scripts/check-bundle.mjs` (written the day the v1.15.3 bundler bug was fixed)
is the template, and the hunt proved these guards catch what tests can't: the
bundle defect shipped through four releases WITH a green test suite, because
nothing executed the built artifact; the freeze classes shipped because the
defect was a *shape* (an unraced await, blocking work on a worker) that no
test failure names until it wedges a user. To institutionalize the pattern:

1. **Known bad shape, not a style opinion.** The guard matches the exact shape
   that shipped a bug, with a header comment citing the incident doc. It is
   narrow and evidence-based, or it gets deleted.
2. **Plain Node, no dependencies, no shell.** `node:fs` + regex/brace-matching
   is enough; it must run identically in CI on every OS and inside any agent
   sandbox that has Node but no `node_modules`.
3. **Fail the build, not a warning feed.** Wire it into the `build` chain in
   `package.json` (`node scripts/<guard>.mjs && …`), before `tsc`/`vite` when
   it scans source (fail fast), after `vite build` when it scans the emitted
   bundle (`check-bundle`).
4. **Both directions must be tested.** Add cases to
   `src/lib/pipelineGuards.test.ts` that prove the guard passes a compliant
   fixture and FAILS a deliberately noncompliant one — a guard that cannot
   fail is a guard that is not running.
5. **Escape hatches are inline, local, and require a reason.**
   `unraced-invoke: exempt — <why>` / `async-blocking: exempt — <why>` on the
   line (≤3 above). The marker is greppable, the reason is read by reviewers,
   and the guard checks it against raw source (markers live in comments, which
   scanners strip).
6. **Document it here.** What each guard catches, the incident that motivated
   it, how to satisfy it, and where the exemptions are.

When a bug hunt ends with a hand-fix everywhere, ask: "is there a shape here a
10-line scanner could have flagged at build time?" — if yes, write the guard
while the evidence is fresh, not when the shape ships a second time.