# Debug-ledger template — the live record of a debugging hunt

> **This is a TEMPLATE, not a document.** At the START of any multi-session
> debugging hunt, copy this file to `tmp/debug/LEDGER.md` in the repo and keep
> it **live** — update it after every probe, not at the end. The workflow that
> uses it is `docs/debugging-runbook.md` (§ The live debug-ledger convention);
> the hunt that proved its need is
> `docs/opencode-terminal-freeze-postmortem.md`.
>
> **Why it exists:** the two-day OpenCode terminal freeze was worked by FOUR
> models in sequence (plus mid-turn provider outages and a 429). Continuity
> depended on hand-written briefs, and disproven theories were only recorded at
> the END — so every new model re-derived the same dead ends. A live ledger
> lets the next model resume in one read instead of two days.

---

## How to use it

```bash
mkdir -p tmp/debug && cp docs/debug-ledger-template.md tmp/debug/LEDGER.md
```

- **Copy it on day one**, the moment a bug looks like it will outlive one
  session — not when it gets desperate.
- **Update it after every probe**: a hypothesis row's `Tried`/`Result`/`Evidence`
  cells are filled in the moment you learn them, never from memory later.
- **Keep the primary repro statement at the top, always current, always
  green/red.** It is the first thing the next reader must know.
- **Never delete a disproven row** — a disproven hypothesis is the most
  valuable line in the file; it is what stops the next model from re-deriving
  it.
- Link evidence to where it actually lives (a DB row, a log path, a transcript
  line, a probe output). 🔴 Never paste `ps eww`-style env dumps or credentials
  into the ledger or transcripts — they leak secrets (see the postmortem's
  "Evidence stores").

---

## 1. Primary repro

> ONE sentence, unambiguous, executable by someone who has not read anything
> else in this file. If it cannot be stated in one sentence, it is not a repro
> yet — keep probing until it is.

```markdown
**Repro:** <in the packaged app (vX.Y.Z, /Applications/ChatOSS.app), spawn
opencode from a Launch card; the card shows only "chatoss: launching …" and
never paints the TUI — while the same spawn works in `tauri dev`.>

**Status:** 🔴 RED   <!-- 🔴 RED = repro still fails | 🟢 GREEN = verified FIXED in the environment it failed in -->
<!-- 🔴 "Component-verified" is NOT green. Green means the PRIMARY repro passes
     in the environment it failed in (packaged app for prod-only bugs).
     Four releases of the terminal freeze shipped "verified" while this line
     was still red. -->
```

## 2. Hypotheses

> Every theory gets a row BEFORE it is tried. Mark the result the moment a
> probe settles it. `Result` is `disproven`, `confirmed`, or `open`.
> Disproven rows stay forever.

| # | Hypothesis | Tried | Result | Evidence (one line) |
|---|------------|-------|--------|---------------------|
| 1 | The paste never reaches the PTY | Dumped the persisted blobs for the wedged session | **disproven** | blobs hold the full TUI — backend captured everything |
| 2 | Off-screen holder parking pauses the xterm renderer | Shipped in-viewport `opacity:0` parking (v1.15.1) | **disproven** (real gate, wrong diagnosis) | symptom unchanged in the packaged build |
| 3 | A bundler defect breaks the bundle | `build.target: 'es2022'` + rebuilt | **confirmed** | DECRQM answers in prod WKWebView; LaunchPanel card paints OpenCode through boot → task → idle |
| 4 | <next theory> | | **open** | |

## 3. Environment notes

> The hunt's environment IS a variable. Record it before you need it.

| Field | Value |
|-------|-------|
| App version | vX.Y.Z |
| Build mode | packaged (`/Applications/ChatOSS.app`) / `tauri dev` / `vite preview` |
| How launched | <e.g. double-clicked from /Applications, fresh ⌘Q relaunch> |
| Node / Vite / Tauri | |
| CLI versions | <e.g. opencode 1.18.26 — vendors ship updates MID-HUNT; re-capture when behavior drifts> |
| Machine / OS | <e.g. macOS arm64 — rAF suspends for non-frontmost windows; PTY reads cap at 1024 bytes> |

## 4. Timeline

> Append-only. Timestamp, action, outcome. This is what tells the next reader
> WHAT CHANGED between the run that worked and the one that failed.

- **YYYY-MM-DD HH:MM** — <what was tried / shipped / observed> → <outcome, one line>.

## 5. Next steps (handoff)

> The FIRST thing the next model/agent should try, in order, with the reason.
> Rewrite this section at the end of every session — it is the hand-off brief.

1. <e.g. Arm `window.onerror` + `unhandledrejection` inside a production build
   (see the postmortem's probe pattern) before ANY new theory.>
2. <e.g. Bisect the input stream chunk-by-chunk against the captured blobs.>