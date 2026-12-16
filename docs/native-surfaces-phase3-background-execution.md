# Phase 3 — Background / scheduled execution (design for sign-off)

**Status:** 🟡 DRAFT — awaiting owner sign-off. **Nothing is built yet.** This doc proposes the model + the decisions to settle before any code (the roadmap and AGENTS.md rule require a signed-off design doc before this XL item is implemented).
**Companion to:** [`native-surfaces-roadmap.md`](./native-surfaces-roadmap.md) (Phase 3 row) + [`native-surfaces-phase0-trust-model.md`](./native-surfaces-phase0-trust-model.md) (the consent posture this inherits).

---

## 1. The problem

Today a `.aip` app's code runs **only while its window is open**. `lib/appRuntime.ts` mounts the app in a sandboxed iframe on open and calls `bridge.dispose()` on close/navigate-away — which tears down its subscriptions, embedded webviews, and global shortcuts. So an app **cannot**: sync or poll a backend, run a timer, send a scheduled reminder, or react to an event while its window isn't on screen. The roadmap's ask: apps that "sync, poll, run timers, or work **while closed**."

## 2. Scoping "closed" — the load-bearing decision

🔴 "Closed" has two very different meanings, and they are wildly different amounts of work:

| Tier | Meaning | Cost |
|---|---|---|
| **3a — window closed, ChatOSS running** | The app's *UI* is gone, but its background code runs inside the still-running ChatOSS process. | Achievable now — matches how **Auto** already works. |
| **3b — ChatOSS quit** | Code runs with no ChatOSS process at all (a true daemon). | Needs a macOS **LaunchAgent / login item / sidecar process**, its own updater + signing + consent story, cross-platform variants. A separate XL effort. |

**Recommendation: Phase 3 = tier 3a only.** This is exactly the reality the existing Auto scheduler already lives in — its own code says *"Runs fire while ChatOSS is open… This is a desktop app, not a server"* (`src/auto/useAutomations.ts`). Tier **3b is a separate, later sub-phase** with its own design doc; flag it, don't commit to it here. (Most "background" app use-cases — sync every N minutes, a daily digest, poll an API — are fully served by 3a as long as ChatOSS is running, which for a desktop app the user lives in, it usually is.)

## 3. Precedent to reuse: the **Auto** app (already shipped)

ChatOSS already has scheduled background execution — for the Code agent. `src/auto/` is a working model to copy, NOT reinvent:
- **Data model** (`auto/types.ts`): an `Automation` = instructions + trigger + history. `AutoTrigger` = `manual | interval{minutes} | daily{h,m} | weekly{wd,h,m}`; `computeNextRunAt(trigger, from)` computes the next fire. **Reuse `AutoTrigger` + `computeNextRunAt` verbatim.**
- **Scheduler** (`auto/useAutomations.ts`): a `setInterval(checkDue, 30_000)` + a `window focus` listener + a 4s startup pass. Fires due items while ChatOSS is open; a missed schedule fires on the next tick/focus. Persists in SQLite (eager). One run at a time per item; the next fire is computed from run-start so slow runs don't stack.
- **Runs are short-lived + audited**: each run is a detached unit with a status (`running/success/failed/needs-input/stopped`) and a one-line summary, capped at `MAX_RUNS_KEPT`.

The insight this gives us: **don't keep app code running continuously — fire short, scheduled, bounded runs.** That sidesteps the two things that would otherwise sink this (see §4).

## 4. The headless runtime — three options

The roadmap named three. Evaluating against WKWebView reality:

1. **Persistent hidden webview** (keep the app's iframe mounted, parked offscreen, never disposed). Simplest to reach, but 🔴 **WKWebView throttles timers in hidden/background windows** — the exact gotcha `useAutomations` calls out — so an app's own `setInterval` is unreliable in the background. And N kept-alive apps = N iframes of memory. Poor fit for reliable scheduling.
2. **Host-run app worker** (a Web Worker running the app's background JS, bridge over postMessage). Cleaner isolation (no DOM), but more new machinery, and background Workers are throttled too. Overkill for v1.
3. **Scheduled short runs (hook the Auto-style scheduler)** ⭐ — the app doesn't run continuously. It declares **background tasks** (trigger + a handler). ChatOSS's scheduler (one foreground-ish timer, like Auto's — NOT a per-app background timer, so no throttle problem) fires a due task by briefly mounting the app **headless**, invoking its declared handler, enforcing a time budget, then disposing it.

🔴 **Recommendation: option 3 as the primary model.** It matches the proven Auto scheduler, avoids the background-timer-throttle trap (the *scheduler* fires, not the app's own timers), bounds memory + runtime naturally, and makes consent legible ("runs `sync` every hour"). A kept-alive/continuous mode (option 1/2, for a persistent socket) can be a later addition once the scheduled model is proven — start with the 80% case.

## 5. Proposed model — scheduled background tasks for `.aip` apps

- **Manifest:** capability `background` + a declared `backgroundTasks: [{ id, trigger, ... }]` list, where `trigger` reuses `AutoTrigger`. The declared set bounds what can run (like `shortcuts`/allowlists — app JS can't invent a new schedule at runtime).
- **The handler:** on fire, ChatOSS mounts the app **headless** (reusing `appRuntime.launchApp` with a new `headless: true` option → offscreen, no visible chrome) and invokes a declared entrypoint. Cleanest surface: the app registers `window.chatoss.background.onTask((taskId) => Promise<void>)` at load; in a headless run the runtime calls it with the fired task id and awaits it (bounded, §6). (Alternative: a separate `background` entry HTML per the manifest — heavier; prefer the single-handler approach.)
- **The scheduler:** a host-side store of every installed app's background tasks + a due-firing loop that **parallels Auto's** (`setInterval` + focus + startup pass), reusing `computeNextRunAt`. Same "fires while ChatOSS is open; missed fires on next tick" contract — documented honestly to creators.
- **The bridge in a headless run:** the app gets `window.chatoss`, but **UI-only capabilities no-op** (webview embed/open, fileDrop) since there's no window; **data/scopedData, http, notifications, chat, clipboardWrite** work — enough to fetch, store, and notify. `capOff` + the per-app Permissions toggles still apply.

## 6. Resource limits + safety (start conservative)

- **Per-run time budget** (e.g. 30–60s), then the headless instance is force-disposed (mirror the PTY/quit-flush kill patterns).
- **One run at a time per task** (Auto's `alreadyRunning` guard) + **a minimum interval floor** (Auto floors interval at 5 min).
- **A cap on background tasks per app** and a global cap on concurrent headless runs.
- **Runs history** per task (status + summary + timestamps, capped) — audited like Auto, surfaced in an "Activity" view (Apps manager or the app card).
- **Kill switch:** the per-app Permissions modal toggles `background` off (stops all its tasks immediately); a global "pause background apps" is worth considering.

## 7. Consent + trust (inherits Phase 0, honors the 2026-07-22 revision)

🔴 Background execution **is** a genuine "runs while you're not looking" power — squarely in the "ask the user" bucket of the revised consent policy (unlike clipboard/webview conveniences). So:
- `background` is **`prompt`-gated + shown on the install screen** (it joins terminal/files/notifications as a genuine-risk capability that warrants up-front disclosure — the install screen already filters to `gating === 'prompt'`).
- It's **toggleable any time** in the per-app Permissions modal (turning it off stops the tasks).
- A **trusted** app still runs background tasks it declared without re-prompting (per §1 of the trust model) — but the capability is disclosed at install regardless.
- Tier 3b (survive-quit) would need a *stronger* consent story (a login item touches the OS) — another reason to defer it.

## 8. Open decisions — please confirm before I build

1. **Scope:** Phase 3 = tier **3a** (runs while ChatOSS is open) only; tier 3b (survive ChatOSS quit) is a later sub-phase with its own doc. ✅/✏️?
2. **Model:** scheduled **short runs** (option 3, hook an Auto-style scheduler) as the primary — not a kept-alive hidden webview. ✅/✏️?
3. **Headless mechanism:** reuse `appRuntime.launchApp` with a `headless` option (offscreen iframe, disposed after each run), rather than a Web Worker. ✅/✏️?
4. **Handler surface:** `window.chatoss.background.onTask(cb)` invoked per fire (vs a separate background entry HTML). ✅/✏️?
5. **Consent:** `background` is `prompt`-gated + install-disclosed + Permissions-toggleable. ✅/✏️?
6. **May a background task call the AI** (`chat.runTurn`) like Auto does, within the time budget — or restrict background to non-AI app logic for v1? ✅/✏️?
7. **Continuous/kept-alive background** (persistent connection) — defer to a later addition after scheduled tasks ship. ✅/✏️?

## 9. Implementation order (once signed off)

1. Manifest `background` capability + `backgroundTasks` declaration (validated) + registry entry (`prompt`, high) + Create-hint/docs.
2. Host scheduler: a store of installed apps' background tasks + a due-firing loop paralleling `useAutomations` (reusing `AutoTrigger`/`computeNextRunAt`), persisted in SQLite.
3. Headless run path: `launchApp({ headless: true })` (offscreen), invoke `background.onTask`, enforce the time budget, dispose. UI caps no-op in headless mode.
4. Runs history + an Activity view; wire the Permissions-modal `background` toggle to start/stop.
5. `dev/native-selftest`: a background task that bumps a `scopedData` counter on an interval (+ `runNow`), observable in the app to prove it fired while the window was closed.
6. Build + install via `scripts/native-smoke.sh` → owner tests in the packaged app (open an app, close its window, confirm the task still fired).

**Not in scope for Phase 3:** surviving a full ChatOSS quit, unbounded continuous execution, sidecar binaries (Phase 4).
