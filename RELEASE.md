# Releasing ChatOSS (Mac + Windows + Linux)

A public release ships installers for **all three platforms** to the public
channel repo: [pagecow/chat-oss-releases](https://github.com/pagecow/chat-oss-releases).
That repo serves two manifests + the downloadable installers:

- **`updater.json`** — the Tauri v2 **updater** manifest that powers the real
  in-app self-update (0.4.2+). A top-level `version` plus a per-platform
  `platforms` map of `{ signature, url }`. The app downloads the artifact at
  `url`, verifies its minisign `signature` against the public key baked into
  `tauri.conf.json`, installs it in place, and relaunches.
- **`latest.json`** — the legacy check used by **pre-0.4.2** builds (which have
  no updater plugin). Those show an Update button that just opens the release
  page. Kept in sync for as long as old installs are in the wild.

Both manifests are refreshed automatically by `publish-releases.yml` on publish.

## How the pipeline works

1. **`release.yml`** — on a `v*` tag push, CI builds **Windows + Linux**
   installers and attaches them to a **draft** release in this repo (`pagecow/chat-oss`,
   public since 2026-12-16 — a draft is visible to collaborators only).
   Because `tauri.conf.json` sets `bundle.createUpdaterArtifacts` +
   `plugins.updater.pubkey`, each installer is accompanied by a detached
   minisign **`.sig`** (signed with `TAURI_SIGNING_PRIVATE_KEY`). macOS is NOT
   built in CI — GitHub-hosted runners can't reach the Apple Developer ID cert
   or notarization creds.
2. **macOS** — built + signed/notarized **locally** (you have the Developer ID
   cert). The local build also emits the updater artifact
   (`ChatOSS.app.tar.gz`) + its `.sig`. The DMG **and** the tarball **and** the
   `.sig` are attached to the same draft release via `gh release upload`.
3. **Publish** — once the Mac assets are attached, publish the release (GitHub
   UI → "Publish release", or `gh release edit <tag> --draft=false`).
4. **`publish-releases.yml`** — mirrors **all** assets to the public repo and
   rewrites **both** `latest.json` and `updater.json` (reading each `.sig` to
   fill the per-platform signature). It's meant to auto-fire on publish, but that
   trigger is unreliable for tauri-action releases (see step 5), so you kick it
   off explicitly with `gh workflow run … -f tag=<tag>`. Because you publish only
   after Mac is attached, the public release ships Mac + Windows + Linux together.

> ⚠️ Publish **after** the macOS assets are attached. Publishing early mirrors a
> Mac-less release — and `updater.json` would then omit both `darwin-aarch64`
> and `darwin-x86_64`, so no Mac user gets an update.

## One-time setup (owner)

Two repository secrets on the `pagecow/chat-oss` repo (public since 2026-12-16 — secrets stay hidden)
(Settings → Secrets and variables → Actions → New repository secret):

### 1. `RELEASES_REPO_TOKEN` — cross-repo mirror

The built-in `GITHUB_TOKEN` can't write to another repo, so the mirror needs a
PAT with write access to the **public** channel repo:

- A **fine-grained PAT** with `Contents: Read and write` on
  `pagecow/chat-oss-releases`, **or**
- a **classic PAT** with the `repo` scope.

Without it, `publish-releases.yml` fails fast with a clear error and nothing is
mirrored. (Reading the source release uses the built-in token, so this
PAT does **not** need any access to `pagecow/chat-oss`.)

**Fine-grained PATs expire** (you choose the lifetime when you create one). When it
lapses, the mirror step fails with an authentication error and nothing reaches
the public channel — create a new PAT and re-run
`gh secret set RELEASES_REPO_TOKEN -R pagecow/chat-oss`. Note the expiry date
somewhere you will see it.

### 2. `TAURI_SIGNING_PRIVATE_KEY` — updater signing

The updater verifies every downloaded artifact against the public key in
`tauri.conf.json` (`plugins.updater.pubkey`). CI must sign the Windows/Linux
artifacts with the matching **private** key:

- **`TAURI_SIGNING_PRIVATE_KEY`** = the full contents of the private key file
  `~/.tauri/chatoss-updater.key` (generated once with
  `npx tauri signer generate -w ~/.tauri/chatoss-updater.key`). Paste the file's
  contents as the secret value.
- **`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`** = empty (the key was generated with no
  password). You can add it as an empty-string secret or omit it.

> 🔑 The private key lives **only** at `~/.tauri/chatoss-updater.key` on the
> maintainer's machine and in this CI secret — it is **never committed**. If it's
> ever lost, generate a new keypair, update `plugins.updater.pubkey`, and ship a
> new version — but note that installs on the OLD pubkey can no longer
> auto-update (they'd need a manual reinstall), so guard the key.

## Local build environment

Because the updater pubkey + `createUpdaterArtifacts` are always on,
**every** `npm run tauri build` needs the signing key in the environment (it
signs the `.app.tar.gz`). Export it once per shell before building/releasing:

```bash
export TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.tauri/chatoss-updater.key)"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
```

### Notarization (so new users don't get the "unidentified developer" block)

Signing-only is fine for a local `/Applications` deploy and for **self-update**
(the updater installs the signed `.app.tar.gz` in place, no Gatekeeper prompt).
But a freshly-**downloaded** DMG needs **notarization** or new users hit the
scary "cannot verify developer" block (notarization removes that; the benign
"downloaded from the internet" quarantine prompt always remains).

Tauri auto-notarizes when the Apple credentials are in the build env. The setup
here uses an **app-specific password** stored in the macOS keychain (so it's not
in a plaintext dotfile), wired into `~/.zshrc`:

```bash
# One-time: store the app-specific password (from appleid.apple.com → Sign-In
# and Security → App-Specific Passwords) in the keychain:
security add-generic-password -U -A -s "ChatOSS-notarization" -a "YOUR_APPLE_ID" -w
# (paste the abcd-efgh-ijkl-mnop password at the prompt)
```

`~/.zshrc` then exports (alongside the updater signing key):

```bash
export APPLE_ID="YOUR_APPLE_ID"
export APPLE_TEAM_ID="Q66FQ33N96"
export APPLE_PASSWORD="$(security find-generic-password -s 'ChatOSS-notarization' -a 'YOUR_APPLE_ID' -w 2>/dev/null)"
```

With those set, `npm run tauri build` notarizes + staples the **`.app`**
automatically (so self-update + the app launch are clean). **Tauri does NOT
notarize the `.dmg` itself, though** — the app inside is notarized, but the DMG
container is left `Unnotarized Developer ID`, which Gatekeeper *rejects* when a
new user opens the download. So a published DMG needs one extra step (see step 3
below). One-time, set up a reusable notary profile:

```bash
xcrun notarytool store-credentials "chatoss-notary" \
  --apple-id "YOUR_APPLE_ID" --team-id "Q66FQ33N96" \
  --password "$(security find-generic-password -s 'ChatOSS-notarization' -a 'YOUR_APPLE_ID' -w)"
```

(Alternative to the app-specific password entirely: an App Store Connect API key
via `APPLE_API_ISSUER` + `APPLE_API_KEY` + `APPLE_API_KEY_PATH` — better if the
Mac build ever moves into CI, but it needs API access enabled on the team.)

> ⏱️ Notarization uploads to Apple + waits for the ticket, adding a few minutes.
> For a **fast local `/Applications` deploy** (golden rule #1) where you don't
> need notarization, skip it: `APPLE_PASSWORD= npm run tauri build` (empty
> `APPLE_PASSWORD` → Tauri signs but doesn't notarize). Always notarize for the
> release build you actually publish.

## Cutting a release

### 1. Bump the version

Bump in **three** places so they stay in sync (the updater compares
`updater.json`'s `version` against the app's version from `tauri.conf.json`):

- `src-tauri/tauri.conf.json` → `"version"`
- `src-tauri/Cargo.toml` → `version` (under `[package]`)
- `package.json` → `"version"`

Commit and push to `main`.

### 2. Build macOS locally (installer + updater artifact)

macOS ships as a **universal** binary (`--target universal-apple-darwin`) — one
build that runs natively on **both Apple Silicon and Intel Macs**. This is the
release standard: a single `.dmg` + `.app.tar.gz` covers every Mac, and
`publish-releases.yml` registers that one tarball under **both**
`darwin-aarch64` and `darwin-x86_64` (same `url` + `signature`) so Intel and
Apple Silicon users alike get in-app self-updates.

> 🍎 **Why universal is the standard (Apple's Rosetta sunset):** Apple has
> announced that Rosetta — the translator that lets Apple silicon Macs run
> Intel-only apps — stays available through macOS 27, and from macOS 28 onward
> only for certain older, unmaintained games. ChatOSS's universal build runs
> natively on both Apple silicon and Intel Macs, so it never depends on Rosetta
> and keeps working through that transition. Keep shipping universal: an
> arm64-only build would strand Intel Mac users, and an Intel-only build would
> strand Apple silicon users on macOS 28+.

```bash
export TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.tauri/chatoss-updater.key)"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
export APPLE_ID="YOUR_APPLE_ID" APPLE_TEAM_ID="Q66FQ33N96"
export APPLE_PASSWORD="$(security find-generic-password -s 'ChatOSS-notarization' -a 'YOUR_APPLE_ID' -w)"
npm run tauri build -- --target universal-apple-darwin
# Outputs (universal):
#   src-tauri/target/universal-apple-darwin/release/bundle/dmg/ChatOSS_<version>_universal.dmg  ← installer
#   src-tauri/target/universal-apple-darwin/release/bundle/macos/ChatOSS.app.tar.gz             ← updater artifact
#   src-tauri/target/universal-apple-darwin/release/bundle/macos/ChatOSS.app.tar.gz.sig         ← its signature
#   src-tauri/target/universal-apple-darwin/release/bundle/macos/ChatOSS.app                    ← the app bundle
```

> ⚠️ **If the build dies with "You have not agreed to the Xcode license
> agreements"** (seen 2026-09-15, after Xcode auto-updated to 27.0 while the
> license plist still recorded 26.3): accept the license once with
> `sudo xcodebuild -license accept`, or build under the CommandLineTools
> toolchain for the same 27.0 tool line —
> `export DEVELOPER_DIR=/Library/Developer/CommandLineTools` (verified: C and
> Rust link probes both pass under it; `codesign`/`notarytool`/`iconutil` all
> resolve).

> Both Rust targets must be installed for the lipo: `rustup target add
> aarch64-apple-darwin x86_64-apple-darwin` (they're also preinstalled on this
> machine and referenced by `release.yml`'s toolchain step).

The build auto-notarizes the `.app` (so the `.app.tar.gz` self-update is clean),
but **not the DMG**. Notarize + staple the DMG so a fresh download isn't blocked:

```bash
DMG=src-tauri/target/universal-apple-darwin/release/bundle/dmg/ChatOSS_<version>_universal.dmg
xcrun notarytool submit "$DMG" --keychain-profile "chatoss-notary" --wait
xcrun stapler staple "$DMG"
# verify: spctl -a -t open --context context:primary-signature "$DMG"  → "accepted / Notarized Developer ID"
```

(The `chatoss-notary` profile was set up once — see the Notarization section
above. The `.app.tar.gz` updater artifact does NOT need this — its app is already
notarized+stapled and its integrity is the minisign `.sig`.)

> 🔴 **If `--keychain-profile` says "No Keychain password item found for profile:
> chatoss-notary", do NOT re-run `store-credentials` and retry** — it will say
> "Credentials validated" and the next `submit` will fail exactly the same way.
> The profile item's ACL is bound to an interactive session, so a `notarytool`
> run from a non-interactive shell (a script, an agent, a CI-ish context) cannot
> read it even though `security find-generic-password -A` on the app-specific
> password still works. Pass the credentials explicitly instead — the same three
> values the build itself uses, so if the build notarized the `.app`, this works:
>
> ```bash
> xcrun notarytool submit "$DMG" \
>   --apple-id "YOUR_APPLE_ID" --team-id "Q66FQ33N96" \
>   --password "$(security find-generic-password -s 'ChatOSS-notarization' -a 'YOUR_APPLE_ID' -w)" \
>   --wait
> ```
>
> Also note `stapler staple` exits **0** on failure ("The staple and validate
> action failed! Error 65"), so a piped `&&` chain happily continues — always
> confirm with `spctl -a -vv -t open --context context:primary-signature "$DMG"`
> and require `accepted / Notarized Developer ID`.

### 2b. Run the packaged self-test — BLOCKING (postmortem card 2)

The two-day OpenCode freeze shipped through four releases that were each
"verified" while the primary repro was still red — because the only
end-to-end verifier was the user, re-testing every shipped build by hand. The
packaged app now verifies ITSELF: `--self-test` boots the built binary into a
diagnostics mode that spawns each installed coding CLI through the real launch
pipeline, asserts TUI paint + task delivery + zero captured webview errors,
writes `self-test-report.json` into the app data dir, and exits nonzero on any
failure.

The packaged gate verifies the **live CLIs plus the error-capture canary in
the real WKWebView** — the one thing nothing else can exercise (a real PTY, a
real tty raw-mode handshake, the real always-on error capture). It does
**not** replay the golden CLI boot-stream fixtures: a real run proved that
because this gate is launched in the background (`"$APP_BIN" --self-test &`),
its WKWebView window is never frontmost, and a non-frontmost WKWebView
throttles timers so aggressively that the fixture replay — pure in-webview
computation with no external events to wake it — never makes progress. The
**golden-fixture regression net is the prod-parity harness** instead: it
already runs against the built bundle in CI on every release (a `needs:` gate
on `release.yml`'s release job, and also in `windows-check.yml`) and can be
re-run locally with `node scripts/prod-parity-repro.mjs`. Before tagging,
confirm the most recent prod-parity run on this branch is green — it gates
the release job automatically, but a maintainer tagging locally should
glance at it rather than assume.

```bash
bash scripts/run-self-test.sh
```

- Builds the universal binary if it is missing, launches
  `ChatOSS.app/Contents/MacOS/chat-oss --self-test`, waits for the report, and
  exits with the app's own code.
- **A nonzero exit FAILS the release — do not tag.** Read the per-CLI
  verdicts (and the error-capture check) at
  `~/Library/Application Support/com.chatoss.desktop/self-test-report.json` —
  its `fixtures` array is always empty; that coverage is prod-parity's job
  (see above).
- A hang is a failure, never a wait-forever: the app's own watchdog exits
  nonzero after 10 minutes if the suite never finishes, and the script has its
  own deadline on top.
- **Safe to run with ChatOSS already open.** `--self-test` mode isolates its
  data dir (`CHATOSS_DATA_DIR=<app-data>/self-test-data/ChatOSS`, wiped per
  run) so the gate's launch server, db writes, and port file never collide
  with the running app's — an earlier version shared the live data dir and
  left the running app's `chatoss launch` saying "ChatOSS isn't running"
  until it was restarted.
- **The gate exercises the CLI that ships in THIS build**, not whatever CLI
  is currently installed: `run-self-test.sh` prepends the freshly-built
  bundle's own `chatoss` to PATH before launching. You no longer need to
  reinstall the CLI from Settings → Launch first for the gate itself to pass.
- A per-CLI **`skip` verdict** means that CLI was not actually exercised — a
  `skip` is not a pass. It covers both "not installed" (that CLI, or the
  `chatoss` launcher itself) and a CLI that boots into a prompt the gate will
  not guess (e.g. codex's "Update now (runs curl | sh)" banner) — the report
  names the exact prompt text and its options. The gate still requires **at
  least one live `pass`**; a run where every installed CLI skipped fails
  closed rather than exiting 0 "having tested nothing."

### 3. Tag and let CI build Windows + Linux

```bash
git tag v0.4.2
git push origin v0.4.2
```

This triggers `release.yml`: it builds Windows + Linux (each installer + a
`.sig`) and creates a **draft** release `ChatOSS v0.4.2` in this repo. (Drafts
aren't public and don't fire the mirror yet.)

### 4. Attach the macOS assets to the draft release

Attach the DMG **and** the updater tarball **and** its signature:

```bash
gh release upload v0.4.2 \
  src-tauri/target/universal-apple-darwin/release/bundle/dmg/ChatOSS_0.4.2_universal.dmg \
  src-tauri/target/universal-apple-darwin/release/bundle/macos/ChatOSS.app.tar.gz \
  src-tauri/target/universal-apple-darwin/release/bundle/macos/ChatOSS.app.tar.gz.sig \
  --repo pagecow/chat-oss
```

(The universal `.app.tar.gz` + `.sig` are what let **all Mac users** — Intel and
Apple Silicon — **self-update**: `publish-releases.yml` detects the universal
Mach-O and registers the single tarball under both `darwin-aarch64` and
`darwin-x86_64`. Omit the tarball/sig and `updater.json` won't have any Mac
entry.)

### 5. Publish, then mirror to the public channel

```bash
gh release edit v0.4.3 --draft=false --repo pagecow/chat-oss   # or "Publish release" in the UI
```

`publish-releases.yml` is *supposed* to auto-fire on publish, but a release
created by `tauri-action` (with the default `GITHUB_TOKEN`) does **not reliably
trigger** the `release: published` event — GitHub suppresses it, so the mirror
sometimes silently no-ops. **So check first, and dispatch only if no run appeared:**

```bash
# Which mirror runs exist for this tag? event "release" = the auto-trigger.
gh run list -R pagecow/chat-oss --workflow=publish-releases.yml -L3 \
  --json databaseId,event,status,conclusion --jq '.[] | "\(.databaseId)  \(.event)  \(.status)/\(.conclusion // "-")"'
```

- A run with `"event": "release"` already running or succeeded for this tag →
  leave it alone. Do **not** dispatch: a manual dispatch queues a second idempotent
  pass behind the first (`concurrency: cancel-in-progress: false` serializes them)
  and shows up as run-list noise. (v1.26.2 and v1.26.3 both auto-fired; v1.26.3's
  duplicate dispatch was cancelled manually with `gh run cancel <id>`.)
- No run appeared → kick it off explicitly:

```bash
gh workflow run publish-releases.yml -R pagecow/chat-oss -f tag=v0.4.3
gh run watch "$(gh run list -R pagecow/chat-oss --workflow=publish-releases.yml -L1 --json databaseId --jq '.[0].databaseId')" -R pagecow/chat-oss
```

If you dispatched while an auto-fired run was live, cancel the duplicate:
`gh run cancel <id> -R pagecow/chat-oss`.

If the watch is cancelled or interrupted but the job hasn't finished, restart the
watch. Keep restarting until the job reaches a final state.

> ⚠️ `raw.githubusercontent.com` caches the manifests for **several minutes** —
> a fetch right after the mirror can still show the previous version (seen
> 2026-09-15: raw served 1.26.2 for ~10 min while the repo commits were already
> 17:24). The commits are ground truth:
> `gh api 'repos/pagecow/chat-oss-releases/commits?path=updater.json&per_page=1'`,
> or read the uncached content with
> `gh api repos/pagecow/chat-oss-releases/contents/updater.json --jq '.content' | base64 -d`.
> The raw URL flips within ~10 minutes and the app then updates on its next check.

That mirrors **all** assets and rewrites **`updater.json` + `latest.json`** on the
public channel. Open installs then see the new version within minutes — on window
focus (throttled ~45s) or the ~20-minute interval — and show the **Update**
button, which downloads + verifies + installs + relaunches in place.
(`raw.githubusercontent.com` caches the manifests for a few minutes.)

## Verifying a release

- `updater.json` reflects the new version + has a `platforms` entry per shipped
  OS, each with a non-empty `signature`:
  https://raw.githubusercontent.com/pagecow/chat-oss-releases/main/updater.json
- `latest.json` reflects the new version (legacy clients):
  https://raw.githubusercontent.com/pagecow/chat-oss-releases/main/latest.json
- **Every `.sig` is a valid signature of its artifact under the key baked into the
  app.** `node scripts/verify-updater-sig.mjs <artifact> <artifact.sig> …` (exit 0
  only if all verify) — run it on the DRAFT's Mac tarball, `-setup.exe` and
  `.AppImage` **before publishing** (AGENTS.md Step 8b), and it passes on the
  public downloads too. It catches a wrong/rotated `TAURI_SIGNING_PRIVATE_KEY`
  secret, which would otherwise make every user's updater silently reject that
  platform's update. `--selftest` proves the checker itself.
- The public release has a universal `.dmg` + `.app.tar.gz` (+ `.sig`) for Mac
  (covers Intel + Apple Silicon), `-setup.exe`/`.msi` (+ `.sig`) for Windows, and
  `.AppImage` (+ `.sig`)/`.deb` for Linux: https://github.com/pagecow/chat-oss-releases/releases/latest
- **🔴 `updater.json` must list BOTH `darwin-aarch64` and `darwin-x86_64`**
  (same url + signature, the universal tarball) plus `windows-x86_64` and
  `linux-x86_64` — all four platforms, all signed. If a Mac key is missing, that
  Mac architecture can't self-update. Verify:
  https://raw.githubusercontent.com/pagecow/chat-oss-releases/main/updater.json
- In the running app: **Settings → Updates** shows the new version and a
  **Download & install** button; clicking it (or the dock's Update button)
  downloads with a live %, then relaunches into the new version.

### Windows spot-check (per release, on a real Windows box or VM)

CI only proves Windows *compiles* — it never runs the app (AGENTS.md golden
rule #9). `windows-check.yml` (`gh workflow run windows-check.yml`) now runs
its built-bundle prod-parity smoke test AFTER `cargo test`, not before — a
browser-infra failure (Playwright download, headless launch) used to sit
first and hide the Rust compile signal on a real run; order is which failure
you see first. Once per release, install the `-setup.exe` on real Windows and
check:

- **No console windows**, ever — not at launch (Ollama detection), not during
  agent runs (`run_command`), not on git/branch/worktree operations, not when
  an MCP stdio server connects (that one would be a *persistent* console).
- **Ollama**: detected when running; "Start Ollama" actually starts it and the
  UI proceeds (the old bug hung the promise forever).
- **Local Servers**: Settings → Local Servers → add KoboldCPP/LM Studio at a
  `http://localhost:…/v1` URL with no API key → its model appears in the
  picker → a chat round-trips.
- **Worktrees**: create one from a Code chat, confirm the Worktrees page shows
  its owning chat, and relaunch the app — worktrees are NEVER auto-deleted
  (there is no startup prune since v1.6.x; deletion is manual via the
  Worktrees page, or the orchestrator's cleanup after a session finishes).
- **Deep link**: browser sign-in round-trips into the running app
  (`chatoss://` + single-instance).
- **In-app update** from the previous version installs (passive mode) and
  relaunches.
- Expected (documented) rough edges: SmartScreen "unknown publisher" until
  Authenticode signing is set up; menu-bar order slightly off (View/Apps
  after Help).

## If the automation isn't set up yet (fallback)

If `RELEASES_REPO_TOKEN` isn't configured, `publish-releases.yml` fails and
neither manifest updates. As a stopgap you can still hand-write `latest.json`
(legacy clients only) — see the snippet in AGENTS.md. **`updater.json` cannot be
hand-maintained** (it needs the real per-artifact signatures), so real in-app
self-update requires the token + signing secret to be set. Set both and this
whole flow is one `git push` + publish.
