# The prod-parity harness — reproduce packaged-app bugs against the BUILT bundle

> **Card 3 of the opencode-terminal-freeze postmortem.** The worked example for
> everything in this doc is [docs/opencode-terminal-freeze-postmortem.md](opencode-terminal-freeze-postmortem.md):
> a two-day hunt where every harness ran against unminified code (121 test files
> run source TS via `tsx`; the browser repro imported bare specifiers through the
> Vite dev server), so the esbuild dead-store defect was structurally invisible
> until a probe was baked into a production build on day two. This harness makes
> that impossible to repeat.

## The rule (read this first)

**For ANY packaged-app bug, step one is establishing which build the user runs.
Step two is reproducing against the BUILT bundle via this harness — BEFORE
theorizing about runtime layers.**

Dev and prod are **different programs**. The dev server serves unminified,
unlowered ESM; the packaged app runs the esbuild-minified, ES-lowered bundle.
Minification, ES-lowering, and dead-store elimination only exist in the latter,
so a bug that lives in the bundle is invisible to every dev-mode verification
path — and every "fix" verified only in dev is unverified where the user is.

## Step one — which build does the user run?

Ask, or read it off a screenshot: **Settings → General → Build** shows the
build fingerprint, baked in at build time (`define` in `vite.config.ts`, read
via `src/lib/buildFingerprint.ts`):

```
ChatOSS 1.15.3 · build target es2022 · Vite 6.x
```

| What the row says | What the user is running |
| --- | --- |
| `ChatOSS <ver> · build target es2022 · Vite <ver>` | The packaged app (or `vite preview` of a real build) |
| `dev (not a Vite build — bare node/tsx)` | Not a Vite program at all (a test, a script) |
| Row missing / old version | An old build — the bug may already be fixed; check the version first |

The three fields matter because each is a build-time decision: the **app
version** (which release), the **build target** (what esbuild lowered to — the
hunt's defect was a lowering artifact), and the **Vite version** (which bundler
pipeline produced the bundle). A bug report that includes this row skips the
"which program is broken?" detour entirely.

## Step two — reproduce against the built bundle

```bash
npm install
npx playwright install chromium        # Linux CI: npx playwright install --with-deps chromium
node scripts/prod-parity-repro.mjs     # builds, previews, replays — see below
```

What the harness does, in order:

1. **Builds the real bundle** — `npm run build` (`tsc && vite build &&
   scripts/check-bundle.mjs`). Pass `--no-build` to reuse an existing `dist/`.
2. **Serves it via `vite preview`** on a free port — the built `dist/`, not the
   dev server. The harness fails if the page reports a non-Vite fingerprint, so
   it can never silently run against dev.
3. **Opens `prod-parity.html` in headless Chromium** (Playwright). That page is
   a second entry of the SAME build (`rollupOptions.input` in
   `vite.config.ts`), so it imports the **same minified, ES-lowered xterm
   chunks** the app's Launch/Code terminals run — the DOM chunk and the
   headless chunk.
4. **Arms `window.onerror` FIRST** — an inline `<head>` script in
   `prod-parity.html` runs before any module code. That one-line listener is
   what solved the hunt: the defect threw `ReferenceError` inside xterm's
   DECRQM handler, xterm swallowed the write callback, and no channel anywhere
   surfaced the exception. The harness fails on any captured error.
5. **Replays every committed fixture** from `fixtures/cli-boot-streams/`
   through the built terminal surface, asserting per fixture:
   - **rows painted** — the DOM terminal painted real content at some point in
     the stream (a wedged write queue paints nothing);
   - **mode-query replies** — when the stream carries DECRQM queries
     (`CSI ? Ps $ p`), the renderer emitted the matching mode reports
     (`CSI ? Ps ; Pm $ y`) on both chunks. Zero replies is the hunt's exact
     signature;
   - **zero window errors** — the page's own capture plus Playwright's
     `pageerror` channel.

Exit code is nonzero on any failure; the report prints one line per fixture
plus the build fingerprint it tested.

### What this catches that dev/tsx cannot

| Failure class | Why dev/tsx is blind | How the harness sees it |
| --- | --- | --- |
| **Minification defects** (the hunt's bug: esbuild's dead-store elimination dropped `let r` and emitted an assignment to an undeclared identifier) | Dev serves the original ESM; `tsx` runs source TS. The broken shape only exists in the minified bundle. | The built chunk throws `ReferenceError` on the first DECRQM query → zero replies, zero paint, and a captured window error. |
| **ES-lowering defects** (the lowering is what created the dead store) | Same — lowering only happens at build time. | Same as above; `build.target` is part of the fingerprint. |
| **Bundle-level regressions** (a chunk that fails to load, a broken dynamic import, a `define` substitution gone wrong) | Dev resolves modules directly; there are no chunks. | The entry chunk must execute cleanly before any fixture runs; load errors fail the harness. |
| **Renderer wedges** (write callbacks that never fire) | `tsx` tests can hang on them, but nothing asserts paint. | Bounded awaits turn a wedge into a failure; the paint assertion catches a terminal that never drew. |

The worked example for all four rows is the postmortem: the DECRQM write-queue
wedge shipped in v1.15.0–v1.15.2 and was only named when
`window.addEventListener('error')` was armed inside a production build.

## The fixtures

`fixtures/cli-boot-streams/<cli>-<variant>.json` — ordered base64 chunks with
**raw PTY read boundaries preserved** (macOS PTY reads cap at 1024 bytes, so
multi-byte UTF-8 splits across chunks; the replay uses a streaming
`TextDecoder`, exactly like the app's `makeChunkDecoder`), plus metadata: CLI
name + version, variant, timestamps, PTY size, auth presence.

Variants (see `scripts/capture-cli-boot.py`): `direct` (the CLI exec'd straight
into the PTY), `login-shell` (typed into an interactive login shell),
`query-reply` (terminal mode queries answered like a real terminal),
`trust-dialog` (a fresh untrusted directory — claude's folder-trust dialog
path), and `opencode-wedged-session` — **the hunt fixture**: the real
2026-09-01 stream whose DECRQM queries wedged the production terminal.

**CLI vendors drift** (opencode went 1.18.25 → 1.18.26 mid-hunt). Re-capture
when behavior drifts:

```bash
npm run capture:cli-fixtures            # all installed CLIs, all variants
python3 scripts/capture-cli-boot.py codex --variants direct,query-reply
```

Live capture stays **out of CI** (needs auth, versions drift) — CI replays the
committed fixtures only.

## Source-level replay (the other half)

`src/lib/cliBootFixtures.test.ts` replays the same fixtures through the
source-level `HeadlessTerminal` (byte-exact, bounded awaits, DECRQM-reply
assertions) and runs as part of `npm test`. It locks the renderer logic; the
harness locks the built artifact. A regression in either fails a test instead
of a user.

## CI

- **release.yml** — a `prod-parity` job (build → preview → replay committed
  fixtures) gates the release job (`needs: prod-parity`): no release ships if
  the built bundle fails the smoke.
- **windows-check.yml** — the same smoke runs on Windows on demand/weekly.

## When to reach for this

1. Any bug that is "packaged-app only" or "works in dev".
2. Any terminal symptom (no paint, wedged input, missing replies) — replay the
   relevant fixture first, then bisect the fixture itself (remove one chunk at
   a time until the behavior flips; the chunk whose removal flips it is the
   cause).
3. Any release — the CI gate runs it automatically; run it locally before
   cutting one.
