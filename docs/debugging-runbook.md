# Debugging runbook — a decision tree for any ChatOSS bug

> **Purpose:** the order of questions and probes that finds the real cause
> fast. It was extracted from the two-day OpenCode terminal freeze
> (`docs/opencode-terminal-freeze-postmortem.md` — the worked example cited
> throughout; READ IT before hunting any terminal/rendering bug). The hunt's
> lesson was method, not code: every wrong theory was a step taken before a
> cheaper question had been answered.
>
> **Golden thread:** the cheapest probe that can DISPROVE your current theory
> comes next — never a more elaborate version of the theory you already have.

---

## Step 0 — triage questions, in this exact order

Ask these BEFORE forming any theory. Each one has killed a wrong theory in a
past hunt. The FIRST response to a bug report is clue-gathering — if the report
does not answer these, elicit them (ask, screenshot, or read the evidence
stores yourself) before diagnosing anything.

1. **Which build is the user running, and how was it launched?**
   Packaged `/Applications/ChatOSS.app` vs `tauri dev` vs `vite preview` are
   **different programs** (minified/lowered bundle vs raw ESM). A prod-only
   bug — like the terminal freeze — is *structurally unreproducible* in dev, so
   this answer decides which environment you must instrument. If the answer is
   "packaged," the prod-vs-dev bisect (Step 0.5) comes before any theory.
2. **What EXACTLY is visible right now?** Ask for a screenshot or a verbatim
   paste. Descriptions compress away the decisive detail — "terminal is broken"
   vs "the card shows `chatoss: launching …` and never switches to the TUI" are
   different bugs (the banner lives in the normal buffer, the CLIs paint into
   the alternate one — a banner that never leaves means the alt-screen switch
   never processed; see the postmortem's "Environment gotchas").
3. **Which OTHER surfaces fail — and which work?** Launch cards vs the
   built-in Code terminal vs other CLIs vs plain `chatoss launch` in
   Terminal.app. A failure that hits TWO surfaces points at shared code (or the
   bundle); a failure that hits ONE points at that surface. The freeze hit
   Launch cards AND the Code terminal AND the orchestrator's headless mirror —
   which is exactly why "harden the JS feed" theories were doomed.
4. **Is there a known-working reference?** If the user names ANYTHING that
   works ("Claude Code is fine", "term-coder works"), **stop and
   differentially test it immediately**: run the SAME input through the working
   surface and the broken one and diff the behavior/bytes. The working surface
   is a control you get for free. 🔴 The "term-coder works" clue sat unused for
   two days of the freeze hunt while four releases shipped wrong fixes.
5. **What versions?** App (Settings/About), Vite/Tauri (build toolchain), and
   the CLI(s) involved. CLI vendors ship updates mid-hunt (opencode went
   1.18.25 → 1.18.26 during this one) — re-capture fixtures when behavior
   drifts, and re-ask version questions if the hunt spans days.

**Step 0.5 — the prod-vs-dev bisect (packaged-app bugs only).** Before
theorizing: reproduce the same input in `tauri dev` (or the parity harness —
`docs/prod-parity-harness.md`, the built bundle via `vite preview`). Dev green +
packaged red ⇒ the bug class is build-only (minification, target lowering,
asset handling, WKWebView-vs-Chrome) ⇒ **stop reading source and go instrument
the built artifact** (Step 4 below). Dev red too ⇒ you have a cheap repro; keep
it. This one bisect cost the hunt two days when skipped.

**Step 0.6 — start the ledger.** The moment a hunt looks multi-session, copy
`docs/debug-ledger-template.md` to `tmp/debug/LEDGER.md` and keep it live (see
§ The live debug-ledger convention below).

---

## The terminal-freeze decision tree

The worked example: every Launch/Code terminal shows the launch banner and
never paints the CLI's TUI. Follow in order — each step is cheap, and each one
DISPROVES a family of theories before you invest in the next.

```
Step 1  Pull the persisted stream from the app DB
        │  ~/Library/Application Support/com.chatoss.desktop/chatoss.db —
        │  terminal_sessions + terminal_output_files; chunk blobs at
        │  …/blobs/terminal-<id> (base64, one PTY read per line).
        │  🔴 SNAPSHOT the rows to a scratch file BEFORE reading — the
        │  running app rewrites them.
        ├─ blobs EMPTY / truncated → the PTY/backend side is implicated:
        │    reproduce outside the app (portable-pty run of the same launch),
        │    check pty.rs, the CLI's own log (~/.local/share/opencode/log/…).
        └─ blobs hold the FULL TUI → backend is HEALTHY. The bug is between
           the PTY read and the painted screen. Continue:
Step 2  Did JS receive the chunks?
        │  Probe inside the app (spare-PTY probe — webview console.log never
        │  reaches tauri dev stdout; see the postmortem's gotchas).
        ├─ JS never saw them → feed/subscription bug (decoder, listener,
        │  session wiring).
        └─ JS saw every chunk → the data is arriving. Continue:
Step 3  Painted-vs-buffer rows
        │  Compare xterm's BUFFER contents (what it parsed) with what is
        │  painted (.xterm-rows). Note the buffer/alt-buffer tell: the banner
        │  is the launcher's stdout in the NORMAL buffer; a card stuck on it
        │  means the alt-screen switch never processed.
        ├─ Buffer empty too → the stream is dying before/at the write.
        └─ Buffer FULL, painted nothing/old frame → the WRITE path is
           throwing or the RENDERER is gated. Continue:
Step 4  🔴 ARM window.onerror + unhandledrejection FIRST, before theorizing
        │  Inside a production build (VITE_PTY_PROBE pattern — see the
        │  postmortem), capture every thrown error to somewhere readable.
        │  xterm swallows write callbacks that never fire; a wedged write
        │  queue usually means an exception escaped the write loop.
        │  In the hunt, the bundler's ReferenceError was ONE LINE away the
        │  whole time and was named in a single probe run once errors were
        │  armed. Do NOT theorize before this is armed.
        ├─ An error fires → you have the mechanism. Go to Step 6 with the
        │  stack, not a theory.
        └─ No error fires → renderer gates (IntersectionObserver pause, DEC-2026
           synchronized output, rAF suspended for non-frontmost windows — the
           postmortem's v1.15.0/1.15.2 entries) or Step 5.
Step 5  Reproduce in the BUILT bundle
        │  docs/prod-parity-harness.md (vite preview over the built bundle —
        │  NOT the dev server). Dev serves unminified, unlowered ESM: a
        │  bundler defect is INVISIBLE there, and every browser repro that
        │  imports through the dev server is structurally incapable of
        │  reproducing it.
        ├─ Repro reproduces in the built bundle only → build-only class.
        │  Continue:
Step 6  Bisect the input stream
        │  Replay the captured blobs chunk-by-chunk into the failing surface;
        │  binary-search until the chunk that wedges it. (The hunt: OpenCode's
        │  chunk 2 — its DECRQM burst ?1016$p ?2027$p ?2031$p ?2004$p ?2026$p
        │  — was the only supported CLI's boot that hit the defect.)
        └─ The wedge chunk names a feature, not a subsystem. Continue:
Step 7  Suspect the bundler/build config
           Lowered syntax + minifier can emit code that throws in strict-mode
           ESM (the freeze: es2020 lowering turned xterm's `let r; (r ||= {})`
           into an assignment to an undeclared variable). Grep the BUILT
           bundle for the bad shape, fix the build config
           (`build.target: 'es2022'`), and pin it with a known-bad-shape guard
           (`scripts/check-bundle.mjs` fails `npm run build` if it returns).
```

**Verification gate (all bugs, not just terminals):** a fix is **VERIFIED only
when the primary repro passes in the environment it failed in** — for a
packaged-app bug that means a production build in WKWebView, by hand or via the
parity harness. A green dev harness plus a green unit suite proves nothing
about prod-only bug classes. The freeze shipped four "verified" releases while
the user's repro was still red. Then leave the failure behind as a fixture:
byte-exact regression test, bad-shape build guard — so the next regression
fails a test instead of a user (the postmortem's "Patterns worth
institutionalizing").

---

## The live debug-ledger convention

**At the START of any multi-session debugging hunt — before the second session
begins, ideally before the first ends — copy the template:**

```bash
mkdir -p tmp/debug && cp docs/debug-ledger-template.md tmp/debug/LEDGER.md
```

Keep it **live**: update it after every probe, not at the end. It holds:

- the **primary repro** (one unambiguous sentence) with an honest 🟢/🔴 status —
  🔴 until the repro passes in the environment it failed in;
- the **hypotheses table** — hypothesis / tried / result (disproven or
  confirmed) / one-line evidence — with disproven rows KEPT FOREVER, so nobody
  re-derives a dead end;
- **environment notes** — app version, build mode, CLI versions, machine;
- a **timeline** — append-only, because the diff between the run that worked
  and the one that failed is usually the bug;
- **next steps** — the hand-off brief, rewritten at the end of every session.

**Why this exists:** the freeze hunt spanned four models (glm-5.3 →
glm-5.3-flash → kimi-k3 → claude-fable-5-1) plus mid-turn provider outages and
a 429. Continuity depended on hand-written briefs, and disproven theories were
only recorded in the postmortem at the END — every new model re-derived the
same dead ends. The ledger is the durable state of the hunt: the NEXT reader
resumes in one read instead of two days. `tmp/` is gitignored scratch — if the
hunt's ledger is worth keeping after the fix lands (postmortem material), move
the relevant rows into the postmortem, not the whole file.

---

## Related

- `docs/opencode-terminal-freeze-postmortem.md` — the worked example: root
  cause, the disproven theories (do not re-derive), evidence stores,
  environment gotchas.
- `docs/debug-ledger-template.md` — the template itself.
- `docs/prod-parity-harness.md` — the built-bundle reproduction harness
  (`vite preview`, not the dev server).
- `AGENTS.md` → "🔍 Debugging & verification rules" — the standing rules this
  runbook operationalizes.