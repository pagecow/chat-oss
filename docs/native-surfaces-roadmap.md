# Native Surfaces Roadmap — making `.aip` apps real desktop apps

**Goal (owner directive):** a `.aip` app should be able to own **native surfaces**, not just live as a sandboxed web widget. It should have everything it needs to be an *actual desktop app* — embedded web content, real OS integration, background execution — while staying secure for untrusted/external apps.

This document is the program plan. It is meant to be executed **phase by phase**, with the engineering discipline in the last section. It is the source of truth for the "native surfaces" task.

---

## The capability pattern (the recipe)

Every native surface is the same shape — the one already proven by the `webview` capability (v0.6.5). Reuse it for all of them:

1. **Manifest** — add the capability string (and any config, e.g. an allowlist) in `src/lib/appManifest.ts` (`AppCapability` union + the `validateManifest` literal list + `normalizeManifest`).
2. **Rust owns the boundary** — the real enforcement lives in `src-tauri/src/main.rs` (command + registration in `generate_handler!`), never in app JS. See `open_webview` / `close_webview` / the `on_navigation` firewall as the template.
3. **Bridge** — expose it on `window.chatoss.*` in `src/lib/appBridge.ts` (capability-gated via `hasCapability`), add the namespace to `src/lib/appBridgeProxy.js`, and put the host-side helper in a `src/lib/<name>Api.ts` module (see `src/lib/webviewApi.ts`).
4. **Approval** — wire labels/gating in `src/lib/approvals.ts`, `src/components/ApprovalModal.tsx`, and the update-diff in `src/lib/externalApps.ts`. Config that IS the security boundary (like `webviewAllowlist`) is sourced from the **manifest**, never from app args.
5. **Docs + agent** — update `src/docs/aiGuide.ts` and `src/docs/DocsSection.tsx`, and the Create agent's platform hint in `src/code/projectContext.ts` (`AIP_PLATFORM_HINT`).

Effort legend: **S** (few-line wire-up) · **M** (real feature) · **L** / **XL** (large / architectural). Risk: Low / Med / High.

---

## Strategic decision underneath everything: the trust model

Native power explodes the attack surface for **external** `.aip` apps (today the sandbox is the protection). Before granting native capabilities broadly, settle a trust model:

- **First-party / trusted** apps → broad native access.
- **External** apps → native capabilities gated harder: **manifest-scoped allowlists** (as `webview` already does), first-use consent, and eventually a **provenance/signing** story.
- Sensible per-capability defaults (e.g. host HTTP restricted to a manifest domain allowlist; clipboard *read* prompts; background execution requires explicit consent).

This decision shapes every capability's default, so it's **Phase 0**.

---

## Phase 0 — Foundations (mostly design; unblocks everything)

| Item | Effort | Notes |
|---|---|---|
| Trust tiers + consent UX for native capabilities | M (design-heavy) | The default security posture every later capability inherits. |
| Generalize the capability plumbing (a small registry so a new capability = one manifest enum + one bridge guard + one approval label) | S | Today these live across `appManifest.ts`, `appBridge.ts`, `ApprovalModal.tsx`, `externalApps.ts`. Consolidate so each later capability is a few lines. |
| Native test harness | S–M | Native surfaces can't be verified in the Vite/browser preview or by `tsc` — they need the packaged WKWebView. Extend the `preview_check` idea into a repeatable build→install→smoke-test loop. |

---

## Phase 1 — Embedded webview ⭐ (the flagship; the PageCOW case)

Real native web views rendered **inside** the app's own layout — in-app browser tabs/panes that load **all** sites (X-Frame-Options ones included), reusing the `webviewAllowlist` + Rust `on_navigation` firewall verbatim.

- **Mechanism:** Tauri `unstable` multi-webview (`Window::add_child`), positioned by pixel rect; a navigation-event stream (URL/title/loading); coordinate translation from the app's sandboxed-iframe space into main-window coordinates; a rect-tracking helper (ResizeObserver + scroll) so it stays glued to its container.
- **Effort: L–XL. Risk: High** — `unstable` feature; the native overlay does **not** clip to the DOM (floats above app chrome, no rounded corners/overlays over it, must re-position every frame); WKWebView positions differently than Chrome, so it **requires real-hardware iteration**.
- **Proof:** rebuild PageCOW on it end-to-end (in-app tabs loading all whitelisted sites).
- **Unlocks:** browsers, embedded dashboards, doc/preview panes, OAuth flows that refuse framing.

The single biggest item; everything else is smaller.

---

## Phase 2 — Quick-win bridge capabilities

Mostly **S effort** — the Tauri plugins already exist; the work is manifest + bridge + approval, not new native engineering. Doing one of these *before* Phase 1 is a good way to exercise the generalized plumbing on something low-risk.

| Capability | Unlocks | Mechanism | Effort | Risk |
|---|---|---|---|---|
| Host HTTP (no CORS) `chatoss.http.request` | Real API clients, any REST/GraphQL backend | `tauri-plugin-http` (reqwest) | M | Med–High (SSRF → gate to a manifest domain allowlist, like `webview`) |
| Clipboard read/write | Copy/paste tools, snippet managers | `tauri-plugin-clipboard-manager` | S | Low–Med (read is sensitive → prompt) |
| Notifications | Reminders, alerts, chat pings | `tauri-plugin-notification` | S | Low |
| Global shortcuts | Launcher / quick-capture apps | `tauri-plugin-global-shortcut` | S–M | Med (conflicts/capture) |
| Open-external (URL/file → user's default app) | "Open in browser/Finder", handoff | `tauri-plugin-shell` (already present) | S | Low–Med |

---

## Phase 3 — Persistence & OS presence (a real model shift)

| Capability | Unlocks | Effort | Risk |
|---|---|---|---|
| Background / scheduled execution | Apps that sync, poll, run timers, or work **while closed** (today an app's code + its registered tools run only while its window is open) | XL | High |
| System tray / menu-bar presence | Always-available utilities, status apps | M | Med |

Background execution is the deepest lift after embedded webview: it needs a headless runtime (a persistent hidden webview, a host-run "app worker," or hooking the existing **Auto/cron** infra), a scheduling model, resource limits, and its own consent story. **Design doc drafted → [`native-surfaces-phase3-background-execution.md`](./native-surfaces-phase3-background-execution.md); awaiting owner sign-off before building** (recommends: runs-while-ChatOSS-open only, scheduled short runs hooking an Auto-style scheduler, a `background` prompt-gated capability). Depends on the Phase 0 trust model.

---

## Phase 4 — Heavy / native (on demand)

| Capability | Unlocks | Effort | Risk |
|---|---|---|---|
| Sidecar binaries / native modules (ship a compiled helper in the `.aip`) | Video/audio processing, local DBs, ML | XL | High (packaging, signing, sandbox escape) — **design doc + sign-off first** |
| Multiple real windows owned by an app | Multi-window tools, detachable panels | M | Med |
| **Multiple ChatOSS OS windows with synced state** (owner request, 2026-07-22) | See below | **L–XL** | Med–High — **design doc + sign-off first** |
| Native app menus, dock badges, file associations | OS-native polish | S each | Low |

### Owner request (2026-07-22): multiple ChatOSS windows, state kept in sync

> "I want the ability to create multiple ChatOSS windows so that I can have say the Code app open in front of me, then on my Mac swipe right using three fingers to go to another ChatOSS window that has say the Kanban app open, but the states all still stay in sync."

Real, independent macOS windows of the **ChatOSS shell itself** (not app-owned child windows) — each can show a different section/app, so the user can put them on separate Spaces / fullscreen and three-finger-swipe between them like native apps. **The hard part is state sync:** each window is its own React tree + in-memory store. SQLite is already the shared source of truth (same DB file), but the in-memory caches (open chats, boards, the active model, settings, run status) diverge — a change in window A must reflect in window B live. Needs a cross-window sync channel (e.g. Tauri events broadcasting store mutations, or a shared-state actor in Rust) layered over the existing SQLite stores, plus a "New Window" affordance (menu + ⌘N-style accelerator) and per-window section state. Architecturally significant → **write a design doc and get owner sign-off before building** (same bar as background execution / sidecars). Depends on nothing in Phases 1–3, so it can slot in whenever the owner wants it.

**Status (2026-07-23):** Design doc signed off; increments ① (New Window + leader election + quit handshake), ② (content-domain event-bus invalidation + baseline reseed) and ③ (singleton-store broadcasts — grants/trust, global data/tools, registry, external apps) are built, and the in-app updater now restarts through the full flush handshake so a relaunch can't drop a just-made edit. Remaining: increment ④ (per-window ProjectRoot + embed guard + single update-owner) and ⑤ (test plan), plus Part B sidecars (shape signed off, build deferred).

---

## Recommended sequence

**Phase 0** (trust model + plumbing + test harness) → **one Phase 2 quick win** (e.g. notifications or clipboard, to shake out the pattern safely) → **Phase 1 embedded webview** (the flagship; rebuild PageCOW on it) → **rest of Phase 2** → **Phase 3 background execution** (its own design doc) → **Phase 4 as needs arise**.

### Progress (as of 2026-07-23 — **MERGED to `main`** and shipped in **v0.6.7**; built on `claude/awesome-bose-996edf`)

- ✅ **Phase 0** — capability registry (`src/lib/capabilities.ts`), trusted-app tier + install-disclosure screen (`approvals.ts`/`ApprovalModal`/`AppsSection`), native test harness (`scripts/native-smoke.sh` + `dev/native-selftest`). See `native-surfaces-phase0-trust-model.md` (owner-signed-off: trusted tier, install disclosure, stricter gating).
- ✅ **Notifications** (Phase 2 quick win) — owner-tested.
- ✅ **Phase 1 embedded webview** — owner-tested end-to-end: in-app tabs, precise positioning + scroll glue, navigate, back/forward/reload, live URL/loading events, allowlist firewall; reference browser `dev/pagecow`; embedded views isolate to their app; Apps pinned last on the dock; **opened apps stay mounted so state persists across switches**. See `native-surfaces-phase1-embedded-webview.md`.
- ✅ **Clipboard (read + write) + consent-policy revision + per-app Permissions modal** — owner-tested & confirmed. Clipboard = two separate SILENT (`declare`) caps via `tauri-plugin-clipboard-manager`. **Consent policy revised (owner, 2026-07-22):** install-disclosure + first-use prompts fire ONLY for `terminal`/`fileAccess`/`notifications`; clipboard/webview/chat/search install + run silently. Every declared capability is toggleable any time via the **⋯ menu → Settings** on the app's sidebar row (`AppsSection` + `approvals.setCapabilityEnabled`/`isCapabilityEnabled`, enforced by `appBridge.capOff`).
- 🔨 **Host HTTP (`chatoss.http.request`)** — BUILT on this branch, **pending owner test**. `allowlist`-gated (no prompt): manifest `httpAllowlist` (bare domains) enforced in the Rust `http_request` command (reqwest, NOT tauri-plugin-http — keeps the per-.aip allowlist + guard fully under our control) + a **Rust SSRF guard** blocking loopback/private/link-local/CGNAT/metadata (incl. IPv4-mapped IPv6), the connection **pinned to the vetted IP** (anti DNS-rebind), **redirects OFF**, 30s / 25 MB caps. `dev/native-selftest` checks allowlisted-fetch-works + off-allowlist-refused + SSRF-blocks-localhost. `tsc` + `cargo check` clean; build+install via `scripts/native-smoke.sh`.
- ✅ **Global shortcuts (`chatoss.shortcuts`)** — owner-confirmed. `prompt`-gated per accelerator (system-wide hotkey = notifications-tier heads-up); manifest `shortcuts` list bounds the registerable set. Rust `register_global_shortcut`/`unregister_global_shortcut` (`tauri-plugin-global-shortcut`, `on_shortcut` → `global-shortcut://fired` → `lib/shortcutsApi.ts` routes to the app callback); bridge unregisters on dispose.
- 🔨 **Open-external (`chatoss.openExternal.open`)** — BUILT on this branch, **pending owner test**. `allowlist`-gated (NO prompt — consistent with the revised consent policy + webview): manifest `openExternalAllowlist` (http/https hosts) + a scheme restriction (**http/https/mailto ONLY — never `file://` or a bare path**) enforced in the Rust `open_external` command (`Shell::open`, reusing `webview_host_allowed`). `openExternalAllowlist` optional (a mailto-only app needs no hosts). `dev/native-selftest`: interactive Open-example.com / mailto buttons + an automated `file://`-and-off-allowlist-refused check. `tsc` + `cargo check` clean. **This completes Phase 2.**
- 🔨 **Phase 3 — background/scheduled execution** (design signed off: `native-surfaces-phase3-background-execution.md`; scope **3a** = runs while ChatOSS is open, NOT survive-quit). Building in increments, each owner-tested before the next:
  - ✅ **Increment 1 (manifest + registry + docs)** — owner-tested. `background` capability (registry `prompt`/high) + a validated `backgroundTasks` declaration (reuses `AutoTrigger`; `background` ⟺ non-empty `backgroundTasks`; max 8; unique ids; trigger-shape checks). Install-disclosure lists each task's schedule. Docs (aiGuide + Docs app + Create hint) document the full `window.chatoss.background.onTask` model.
  - ✅ **Increments 2 + 3 + self-test core** — **owner-verified working** (self-test counter advanced after Allow — a headless run fired while ChatOSS was open). Commits `2007a0d` scheduler + run path, `fc332ef` self-test. 🔴 Owner test also surfaced a shared-modal bug → **fix `3919803`: the consent `ApprovalModal` no longer dismisses on an outside click / Escape** (both resolved `'denied'`, which PERSISTS — an accidental click-away silently disabled a capability). All prompts now require an explicit button. Host scheduler `lib/useBackgroundTasks` (parallels `useAutomations`: 30s interval + focus + startup pass; reuses `computeNextRunAt`; state in the eager SQLite domain `background_tasks`). Headless run path: `launchApp({headless})` parks an offscreen 1×1 iframe (still runs JS → dodges the WKWebView bg-timer throttle); bridge `background.onTask` + a runtime-only `runBackgroundTask` awaited within a time budget (`lib/backgroundApi`, ~60s, force-dispose); proxy `background` namespace. **Runs SERIALIZED** (one at a time) — the simplest concurrency cap AND it means the first-use consent prompt can't race. Consent: `isCapabilityEnabled` gate + first-use `requestApproval('background')`. New interval tasks fire soon after enable, then on interval. `dev/native-selftest` declares a `bg-tick` task that bumps a `scopedData` counter (interactive "Refresh count" + a check) — the count rising while the window is closed is the proof. `tsc` clean; no Rust changed.
  - 🔨 **Owner-test fix round (commit `65e4372`)** — **pending owner re-test.** Four bugs the first Phase-3 test surfaced: (1) consent prompts now **park embedded native webviews** while pending (`ApprovalModal` → `session.setObscured` → bridge `effectiveVisible()`; a native view floats above ALL DOM including the modal — the prompt was invisible + unanswerable, the user stuck); (2) approval requests **queue** instead of resolving the previous prompt `'denied'` (a background fire could silently persist a denial of a DIFFERENT pending prompt); a sticky decision auto-answers queued duplicates; (3) embedded webviews are **clipped to the app iframe** (`toWindowRect` intersects; fully-out → park) so a scrolled embed can't paint over the titlebar/host chrome; (4) **headless guards** enforce the §5 working set (webview/files/shortcuts/terminal/clipboardRead/openExternal/global-tools refuse) + new `background.isHeadlessRun()` so apps gate load-time side effects — the self-test had been posting notifications + clobbering the clipboard on every headless fire; headless close no longer detaches the visible session's tool executors.
  - ✅ **Increment 4 — Background Activity view + Run-now** (commits `5feb825` view + `d2abeae` toggle-liveness, merged `f3ef04e`): a "Background activity" section in the Apps manager (shown only when an installed app declares `backgroundTasks`) — per-task schedule (`describeTrigger`), status line (Next run in Xm / Running… / Off in Permissions / Manual), last-run badge + summary, an expandable 10-deep runs history, and a **Run now** button (disabled while running or toggled off). Built by a delegated agent (orchestrator pattern), reviewed + amended by the architect: `approvals` gained a grant-change subscription (`subscribeCapabilityGrants`) so the view reflects Permissions toggles the same instant they stop the scheduler. Increment 5's observable (the selftest `bg-tick` counter) shipped with increments 2–3; Run-now closes its remaining ask.
- ⏭️ **Then Phase 4** (multiple synced ChatOSS windows + sidecar binaries), requiring its **own design doc + owner sign-off BEFORE building**. Then the **closing creator-simplicity gate** (above).
- ✅ **Merged to `main` 2026-07-23** (owner-directed): the branch was replayed onto `native-surfaces-clean` with the 4 `Co-Authored-By` trailers stripped (rule 5) before merging — identical trees, clean messages. Pre-merge review (two independent passes) fixed: the edit-composer portal cancel bug + EffortSelector guard (from the parallel backlog commit `ac81250`) and the background-task reconcile-before-apps-loaded wipe. Shipped as **v0.6.7**. The final comprehensive Docs-app + AI-guide pass rides with the remaining Phase-3 increments.

Rationale: settle the security posture once, warm up on something safe, then take on the big risky flagship with the harness already in place — instead of making embedded webview *also* debut an untested capability framework.

---

## Closing gate — keep it SIMPLE for creators (owner directive, 2026-07-23)

**Before this program is "done," step back and verify we haven't made creating + publishing a `.aip` desktop app too complicated.** The whole point of native surfaces is to let a creator build *any* kind of desktop app with real access to the computer — **without** Apple notarization, a paid developer account, code-signing ceremonies, an app-store review, entitlements files, or a build toolchain. A `.aip` stays just a folder of HTML/CSS/JS + `app.json`, zipped and renamed; publishing stays drag-and-drop.

The security model must serve that goal, not fight it:
- **Only genuine security risks ask for consent.** Broad machine/data access (terminal, files) warns at install and prompts in context; OS-bounded conveniences (clipboard, notifications, web windows, host-HTTP behind its allowlist) install and run without friction. The user always *sees and can revoke* everything in the per-app Permissions panel (⋯ → Settings). This line was already re-drawn once on owner feedback (2026-07-22) — keep it there; the user should learn about the things that could actually get their computer hacked, and nothing else.
- **A creator should never face a prompt, allowlist, or manifest field they don't understand.** Declaring a capability = one manifest string (+ an allowlist for network/webview). No signing, no entitlements, no plist surgery, no CLI.
- **Do a real end-to-end audit:** build a few representative apps the way a creator would (from the Create agent) — e.g. a menu-bar utility, an API client, an in-app browser — and confirm idea → running app → shared `.aip` is short and obvious. Fix anything that makes a *legitimate* app feel gated or ceremony-heavy, and report residual friction to the owner.

**Success measure:** a creator can ship a real desktop app in an afternoon, and a user installing it is warned about exactly the things that could hurt them — no more, no less.

---

## Engineering discipline (mandatory for the executing task)

- **Branch-first**, per `AGENTS.md` golden rules; `npx tsc --noEmit` green before building; merge to `main` and push.
- **One capability at a time.** Do not big-bang the whole program in a single change.
- **Native surfaces need real-hardware testing.** For each shippable increment: build the packaged app, install to `/Applications` (the rename dance), and **STOP for the owner to test in the real WKWebView app and approve** — the browser/Vite preview and `tsc` cannot verify native behavior.
- **Never autonomously cut a public release.** Releases auto-update every user within minutes. Build + install locally, then get the owner's explicit go before tagging/publishing/mirroring (follow the `AGENTS.md` release recipe when approved).
- **Design doc + owner sign-off before the XL items** (background execution, sidecar binaries) — they're architecturally significant and security-heavy.
- **Security-first for external apps:** settle the trust model (Phase 0) before granting external apps native power; gate risky capabilities behind manifest allowlists + consent, mirroring how `webview` sources its allowlist from the manifest and enforces it in Rust.
- **Keep docs current** as capabilities land: `AGENTS.md`, the Docs app (`src/docs/*`), and the Create agent's platform hint (`src/code/projectContext.ts`).

## Reference implementation to copy: the `webview` capability (v0.6.5)

- Manifest: `src/lib/appManifest.ts` (`'webview'` + `webviewAllowlist`, validated/normalized).
- Rust firewall: `src-tauri/src/main.rs` (`open_webview` / `close_webview` + `on_navigation` host allowlist check; registered in `generate_handler!`).
- Bridge: `src/lib/appBridge.ts` (`webview` namespace, capability-gated, allowlist from manifest) + `src/lib/appBridgeProxy.js` (`webview: makeProxy('webview')`) + host helper `src/lib/webviewApi.ts`.
- Approval labels: `src/components/ApprovalModal.tsx`, `src/lib/externalApps.ts`.
- Docs: `src/docs/aiGuide.ts`, `src/docs/DocsSection.tsx`. Agent hint: `src/code/projectContext.ts` (`AIP_PLATFORM_HINT`).
- Existing Tauri plugins present (don't re-add): shell, fs, dialog, deep-link, updater, process, decorum. Phase 2 adds: `tauri-plugin-http`, `tauri-plugin-clipboard-manager`, `tauri-plugin-notification`, `tauri-plugin-global-shortcut`.
