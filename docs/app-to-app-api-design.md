# App-to-App API system — design (complete version, no v1)

**Status:** design complete; runtime implemented per this doc (see
`src/lib/appToAppApi.ts`). Owner sign-off requested on the decision points at
the end.

**Last audit (2026-08-21)** — four things this doc described that the code did
not do, now fixed, plus two new capabilities. Read this list before trusting an
older copy of the doc:

| # | Was | Now |
|---|---|---|
| 1 | The 5-min headless idle timer could fire mid-call (an earlier call armed it and nothing disarmed it; a short concurrent call armed a fresh one) — it pulled the engine's frame out from under a long `runTurn` and out from under a human-in-the-loop ask | The countdown is **disarmed on call entry** and armed only when the **last** in-flight call settles (`inFlight` + `pendingCalls`), and re-checks at fire time |
| 2 | `apiRequests.minVersion` was documented as enforced in five places and had **zero enforcement code** | Enforced at call time against the target manifest's `version`, with an error naming **both** versions |
| 3 | An app had to name every target app id at install time | `"appId": "*"` — a **wildcard** request (install-consent only, disclosed unmistakably) |
| 4 | No discovery: nothing could enumerate the APIs the OS exposes | `listAppApis()` — built-in services + installed apps, with live-session status |
| 5 | No way for a .aip app to REPLACE a built-in section (two "Code" pills after installing the .aip Code app) | `"supersedes": ["code"]` + reversible resolution in `lib/appRegistry.ts` |

## The vision

Every .aip app can EXPORT an API (functions it serves) and CALL other apps'
APIs — the Kanban app is the flagship: its boards API becomes callable by any
app or agent, even when Kanban is closed. Apps compose like OS services.

## The model

### 1. Manifest declarations (consent at install/update, zero runtime prompts)

```jsonc
{
  "apiExports": [
    {
      "name": "getBoards",            // the exported function name
      "description": "List the user's Kanban boards.",
      "params": { "type": "object", "properties": {} },
      "why": "Other apps read the user's boards."
    }
  ],
  "apiRequests": [
    {
      "appId": "com.chatoss.kanban",  // whose API this app wants to call
      "methods": ["getBoards"],       // optional; absent (or ["*"]) = any method
      "minVersion": "1.2",            // optional pin, ENFORCED at call time
      "why": "Show the user's boards in this app."
    },
    {
      "appId": "*",                   // 🔴 ANY installed app or built-in service
      "methods": ["*"],
      "why": "This app documents and exercises other apps' APIs."
    }
  ]
}
```

- The install/update disclosure shows both lists (like dataStoreRequests /
  toolsStoreRequests today). Approving the install approves the API surface —
  **no runtime prompts, ever**.
- An app can only call APIs it declared in `apiRequests`; a caller can only
  reach methods the target declared in `apiExports`. Both are enforced by the
  host, never by app args.
- 🔴 **The apiRequests rule lives in ONE function**:
  `apiRequestAllows(manifest, targetAppId, method)` in `lib/appManifest.ts`. The
  bridge's `apps.call` guard (the fast path) and the host router (the authority,
  via `CallAppApiOptions.callerAppId`) both call it — a wildcard can never be
  honoured by one layer and refused by the other.

#### The `"*"` wildcard (developer tools)

A tool that documents and exercises *other* apps' APIs — the API Explorer —
cannot name its targets at install time. `{"appId": "*", "methods": ["*"], "why":
"…"}` grants "the exported API of ANY installed app or built-in service". The
model is unchanged (install-time consent, zero runtime prompts), so the
**disclosure** carries the weight: `describeApiRequest` renders it as
**"Can call the exported API of ANY installed app"** at risk `high`, and
`validateManifest` requires a non-empty `why` and rejects a `minVersion` on it
(a pin against every app on the machine is meaningless). An EXACT `appId` entry
always wins over the wildcard, so an app can hold `"*"` and still pin one named
target.

### 2. The runtime: headless service model

- `window.chatoss.apps.registerApi(name, handler)` — the app registers its
  exported handlers at load (the manifest declares the names; the runtime
  registers the implementations). The host validates `name` against the
  manifest's `apiExports`.
- `window.chatoss.apps.call(appId, method, args)` — the host routes the call:
  - The target app is OPEN → the call goes to its live frame.
  - The target app is CLOSED → the host **boots it headless** (offscreen
    sandboxed iframe, same runtime as a background task), waits for it to
    register its handlers, dispatches the call, and returns the result.
- **Lifecycle** (host-owned):
  - Headless-booted sessions idle-timeout after 5 minutes **of no in-flight
    calls** and dispose.
  - 🔴 **Idle is not "5 minutes since the last call started."** The countdown is
    DISARMED the moment a call enters the session and re-armed only when the
    LAST in-flight call settles (`ApiSessionState.inFlight` covers the boot +
    handler-wait window that `pendingCalls` does not, and the fire callback
    re-checks). Two ways the old code killed a live run: a long `runTurn` that
    started while a countdown armed by an EARLIER call was still ticking, and a
    short concurrent call — the `answer` that settles a human-in-the-loop ask —
    arming a fresh countdown while the `runTurn` it belongs to was still in
    flight. The engine's interactive requests settle in up to 5 minutes
    (`engineService/app.js` REQUEST_TIMEOUT_MS), so a user thinking for four
    minutes used to be exactly the shape that lost the session.
  - Crash recovery: a frame error disposes the session; the next call re-boots.
  - Resource limits: one headless session per app; calls queue on it.
  - Call timeout: 30s per call (the caller gets an error, not a hang). The
    timeout timer is cleared when the call settles — a 30-minute `runTurn`
    budget must not leave a timer (and its rejection) armed for half an hour.
- **Versioning:** the manifest `version` is the API version. `apiRequests`
  entries may pin `minVersion`, and 🔴 **the host enforces it** in `callAppApi`
  (the one layer that knows the target's real manifest version): the call is
  refused before the target is booted, with an error naming BOTH the required
  and the installed version. Comparison (`compareAppVersions`) is dotted-numeric
  with missing segments read as 0 (`"1.2" === "1.2.0"`); a leading `v` and any
  prerelease suffix are ignored — a pin is a floor, not a semver range solver.
  Enforcement needs the CALLER's identity, so `apps.call` passes
  `callerAppId` through `CallAppApiOptions`; a host-internal call (an agent
  invoking an exported API as a global tool) passes none and carries no
  declaration to enforce.

### 3. Agent-facing unification

An app's `apiExports` are ALSO registered as global tools
(`<appId>.<method>`, e.g. `com.chatoss.kanban.getBoards`) callable by any
agent in any app. The tool executor routes through the SAME `callAppApi` —
so an agent can call a closed app's API and the host boots it headless. This
upgrades the existing global-tools "while open" limitation: exported APIs
work headless, always.

### 3b. Built-in services (the Agent Engine)

Besides installed .aip apps, the OS ships **built-in services** — service
apps registered in `lib/appRegistry.ts` (`BUILT_IN_SERVICES`) that are always
available and never appear in the dock. The first is the **Agent Engine**
(`com.chatoss.engine`): the platform coding-agent engine (multi-round tool
loop, modes, verify gate, compaction) that Code, Create, Term Coder, and any
coding app plug into via `apps.call('com.chatoss.engine', 'runTurn', …)`.

- The service's files are bundled in the app (`src/lib/engineService/`); the
  runtime boots it headless with `forceInline` (the aip:// protocol only
  serves installed apps).
- A built-in service's headless session is seeded with the CALLING app's
  picked roots (`BridgeHooks.seedRoots`), so the service's default tool
  executor can work in folders the caller's user already consented to.
- `runTurn` is long-running: callers pass a long `timeoutMs` through
  `apps.call`'s 4th argument (the 30s default would cut it off), and the
  headless idle timer is armed when a call COMPLETES, never mid-flight.
- Progress streams through the Global Data Store key `engine.progress`
  (the app-to-app API is data-in/data-out; the data store is the push
  channel); interactive hooks (ask_question, request_agent_mode, caller
  tool execution) publish an event with an `id` and await the caller's
  `answer` API.
- The engine's hook design is preserved: `executor: 'caller'` lets the
  calling app execute tools with its own executor; `executor: 'default'`
  uses the service's built-in-trust executor.

### 3c. Discovery — `listAppApis()`

The OS vision is that any app can expose APIs, data and tools that any other app
or agent can **find** and use, so the surface has to be enumerable:

```ts
listAppApis(): Promise<Array<{
  appId, name, version, icon?,           // version IS the API version
  installed, builtIn, running,           // running = a live session right now
  exports: Array<{ name, description?, params?, why?, tools? }>,
  requests: Array<{ appId, methods, why }>,
}>>
```

It covers **built-in services first** (always available) then installed .aip
apps in install order, reading everything from the manifests. `running` is a
status light, not a precondition — a closed app still answers calls (the host
boots it). `tools` says whether the export is also callable by any agent as the
global tool `<appId>.<name>`. It is **async** because a built-in service's
manifest is parsed from its bundled `app.json` on first use (a Vite `?raw`
import); a service whose manifest fails to load is skipped rather than failing
the whole listing — discovery must never be all-or-nothing.

### 4. Security

- The calling app's `apiRequests` must name the target app — or hold the `"*"`
  wildcard, which is disclosed as the broadest grant in the system
  (install-approved either way). The rule is `apiRequestAllows`, checked by the
  bridge AND again by the host router, which additionally enforces the
  `minVersion` pin.
- The target's `apiExports` must name the method.
- The target app's OWN capabilities still bound what the call can do (the
  headless boot builds the bridge from the target's manifest — a caller can
  never grant the target more power than the target itself has).
- Headless boots are sandboxed iframes with the same bridge as any app run.
- Args/results cross postMessage as structured-clone-safe JSON (functions are
  stripped — APIs are data-in/data-out, not callback-passing).

## 5. Superseding a built-in app (the .aip conversion program)

Converting the built-in apps into .aip apps needs a way for an installed app to
**replace** a built-in section — without it, installing the .aip Code app leaves
the user with two "Code" pills, and Connect/Docs (pinned right-side utilities)
cannot even be hidden.

```jsonc
{ "supersedes": ["code"] }   // built-in module ids, not app ids
```

- **Validation** (`appManifest.ts`): every entry must be in
  `SUPERSEDABLE_MODULES` — every dock app **except `apps`**. 🔴 The Apps manager
  is the only surface that can uninstall or hide the superseding app, so an app
  that could replace IT could strand the user with no way back.
- **Disclosure**: `supersedeDisclosureLines(manifest, labelFor)` renders
  "Replaces the built-in Code app" (risk `high`) for the install screen.
- **Resolution** (`appRegistry.ts`): `resolveSupersedeState(claims)` is pure and
  the whole rule:
  - **Reversible by construction** — a claim only counts while the app is
    installed AND dock-visible, so uninstalling *or hiding* it restores the
    built-in immediately. Hiding is the escape hatch, and it needs no new UI.
  - **Deterministic** — two apps claiming one built-in is not an error: the
    earliest-installed claim wins (app id breaks ties) so a later install can't
    silently steal a slot the user lives in; the losers come back in
    `alsoClaimedBy` for the Apps manager to warn about.
  - **Never trusts the record** — an unknown/illegal module id is dropped
    (`supersedeClaimsOf`), never thrown, so an old record can't break the dock.
- **What the dock + router read**: `supersededBuiltIns()`, `supersederOf(module)`,
  `isBuiltInSuperseded(module)`, `useSupersededBuiltIns()` (React). The state is
  refreshed by every mutation path that can change the answer (install,
  uninstall, dock-visibility, cross-window reload) via `refreshSupersedes()`,
  which is async ONLY because `externalApps` imports the registry and must
  therefore be imported lazily here.

## Decision points for the owner

1. **Tool naming:** exported APIs become global tools as `<appId>.<method>`
   (recommended — no collisions, self-documenting) vs. bare method names.
2. **Idle timeout:** 5 minutes for headless-booted sessions (recommended) —
   longer/shorter?
3. **Call timeout:** 30s per call (recommended).

## Implementation map (done)

- `src/lib/appManifest.ts` — `apiExports`/`apiRequests`/`supersedes` types +
  validation, the ONE apiRequests rule (`apiRequestFor`/`apiRequestAllows`), the
  wildcard + supersede disclosure copy (`describeApiRequest`,
  `supersedeDisclosureLines`), and version comparison (`compareAppVersions`,
  `satisfiesMinVersion`).
- `src/lib/appRegistry.ts` — built-in services + supersede resolution
  (`resolveSupersedeState`, `supersededBuiltIns`, `supersederOf`,
  `isBuiltInSuperseded`, `useSupersededBuiltIns`, `refreshSupersedes`).
- `src/lib/capabilities.ts` — install-disclosure lines for both lists; it should
  render apiRequests through `describeApiRequest` and append
  `supersedeDisclosureLines` so the wildcard and the replacement are unmistakable.
- `src/lib/appToAppApi.ts` — the host runtime (session registry, headless
  boot, call routing, lifecycle, timeouts).
- `src/lib/appRuntime.ts` — session registry hook + API-call message plumbing.
- `src/lib/appBridge.ts` — the `apps` namespace (registerApi/call).
- `src/lib/appBridgeProxy.js` — the `apps` proxy (handler registry + dispatch).
- `src/lib/globalToolsStore.ts` — exported APIs as headless global tools.
- `src/lib/appToAppApi.test.ts` — the regression suite. It COMPILES the shipped
  `appToAppApi.ts`/`appRegistry.ts` with esbuild and runs them in a `vm` realm
  with stubbed collaborators and a hybrid clock (short polls real, the 5-minute
  idle timer virtual), so the lifecycle is testable in milliseconds and the code
  under test is the code that ships.
