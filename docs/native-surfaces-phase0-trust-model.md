# Phase 0 — Trust model & capability plumbing (design for sign-off)

**Status:** ✅ signed off (owner, 2026-07-22). Decisions recorded in §Decisions. Implementation follows.
**Companion to:** [`native-surfaces-roadmap.md`](./native-surfaces-roadmap.md) (the program spec).

This is the security posture every later capability inherits. It has three deliverables, matching the roadmap's Phase 0 row: (1) **trust tiers + consent UX**, (2) **generalized capability plumbing** (a registry), (3) **a native test harness**. No new native power for external apps ships until this lands.

---

## 1. Trust tiers (D1 → **three tiers**, trusted-external added now)

| Tier | Who | Native access |
|---|---|---|
| **First-party** (`builtIn: true`) | ChatOSS's own dock apps | Broad — pre-approved for everything they declare, no prompts (unchanged). |
| **External — untrusted** (default for every `.aip`) | Installed `.aip` files | **Strict** (§2): install disclosure required, and every `prompt`-style capability prompts in-context on first use; `allowlist`-style stays Rust-bounded. |
| **External — trusted** (user promotes it) | An `.aip` the user explicitly marks trusted | **`prompt`-style capabilities stop prompting** for that app (equivalent to pre-granting `always` for its *declared* capabilities). Nothing else changes. |

### The trusted tier, engineered against the footgun

A user-granted trust tier is a social-engineering risk (malware says *"please trust me"*). These mitigations are **load-bearing**, not optional:

1. **Trust is granted ONLY in ChatOSS's own chrome** — a toggle on the app's card in the **Apps manager**, defaulting **off**. There is **no bridge method** for an app to request, trigger, or even read its own trust state. An app cannot nag for trust or behave differently when trusted in a way it can detect and exploit.
2. **Trust reduces *prompting*; it never widens *power*.** A trusted app can still only use capabilities it **declared** (and that the user saw on the install screen). Trust turns first-use prompts into auto-`always` for those declared `prompt`-style capabilities — nothing more.
3. **Trust cannot widen a Rust-enforced boundary.** `allowlist`-style capabilities (`webview`, host-HTTP) stay bounded by the manifest allowlist and the SSRF guard **in Rust regardless of trust** — trust is simply irrelevant to them (their boundary was never a prompt). A trusted browser app still can't navigate off its `webviewAllowlist`; a trusted HTTP app still can't reach `localhost`.
4. **The toggle states the risk** ("Trusted apps use their declared capabilities without asking each time — only trust apps from a source you trust") and **promoting an app to trusted is itself a deliberate confirm** (it is not a silent switch).
5. **Revocable + audited.** Un-trusting is one click and clears the auto-grants; the Permissions panel still lists every effective grant.

Mechanically this is a thin layer over the existing `approvals.ts`: "trusted" = when an approval is requested for a declared capability of a trusted app, resolve `always` without showing the modal (and record it as trust-derived so un-trusting can sweep it). **Provenance / code-signing remains deferred** to a later named phase; the registry (§3) leaves a seam for a future signature-based auto-trust that wouldn't need the manual toggle.

---

## 2. Consent UX — three gating styles + install disclosure

Every capability is assigned exactly one **gating style**. All three already exist in the codebase; Phase 0 names them and makes the registry the place each capability's style is declared.

| Style | Boundary | Prompt? | Current examples | Use for |
|---|---|---|---|---|
| **`declare`** | Manifest declaration (shown at install) | No runtime prompt | `chatApi`, `fileDrop`, `webSearch` | Low-risk, low-sensitivity. |
| **`prompt`** | `requestApproval()` at first use, scoped, always/once/deny | Yes, in-context | `terminal` (per command prefix), `fileAccess` (first use) | Sensitive actions the user should judge in context. |
| **`allowlist`** | An allowlist **in the manifest**, enforced **in Rust**, unwidenable by app JS | No per-call prompt (the allowlist *is* the boundary) | `webview` (`webviewAllowlist`) | Reaching external resources (network/navigation) — bound the target set, enforce in Rust. |

Plus the existing **update-diff** prompt: a same-id reinstall that adds any new capability / data key / tool triggers the `app-update` approval (once-only, never "always").

### New in Phase 0: install-time disclosure for external apps (D2 → **accepted**)

Today an external `.aip` **installs silently** — the user only meets a capability at first use (`prompt` style) or never (`declare` style). That is fine for today's five capabilities; it is **not** fine once an app can hit the network, read the clipboard, register global hotkeys, or run in the background.

So Phase 0 adds a one-time **install consent screen** for external apps: before the app is added to the dock, show every capability + allowlist it requests, in plain language sourced from the registry, with **Install / Cancel**. Built-ins skip it. This is the roadmap's "first-use consent," placed honestly at install (matching browser-extension / mobile norms) and reusing the existing approval singleton + modal styling. It does **not** replace the `prompt`-style in-context prompts — those still fire for `terminal`/`fileAccess`/clipboard-read/etc. (unless the app is trusted, §1); the install screen is disclosure + a go/no-go gate.

### Per-capability gating (D3 → **stricter overall**)

The owner chose the stricter posture: **anything that touches the OS or an arbitrary network target prompts at minimum, and network / navigation / open-external are additionally bounded by a manifest allowlist enforced in Rust.** Only capabilities that are internal to ChatOSS or *are themselves* the user's action stay `declare`-only.

| Capability | Style | Risk | Notes (stricter posture) |
|---|---|---|---|
| `chatApi` | `declare` | Low | Internal — runs the local model; not a native/OS surface. Disclosed at install. |
| `fileDrop` | `declare` | Low | The user's own drag **is** the consent. |
| `webSearch` | `declare` | Low | Fixed backend (signed-in Ollama / ChatOSS plan), not arbitrary hosts. Disclosed at install. |
| Notifications | **`prompt`** | Low→Med | *Was declare.* First notification prompts; `always` available (auto for trusted apps). |
| Clipboard **write** | **`prompt`** | Low→Med | *Was declare.* First write prompts; `always` available. |
| Clipboard **read** | `prompt` | Med | Reads whatever the user last copied (could be a password). |
| Global shortcuts | `prompt` | Med | Accelerators listed in the manifest; first registration prompts (capture/conflict); `always` per accelerator. |
| System tray (Phase 3) | **`prompt`** | Med | *Was declare.* First tray registration prompts. |
| Open-external (URL → default app) | **`allowlist` + `prompt`** | Med | *Was prompt-only.* Manifest `openExternalAllowlist` (hosts) enforced in Rust; **http/https/mailto schemes only — never a bare local executable/file path**; first use per host still prompts. |
| **Host HTTP** (`http.request`, no CORS) | `allowlist` | **High** | Manifest `httpAllowlist` (bare domains, like `webviewAllowlist`) enforced in Rust. **SSRF guard: Rust also blocks loopback / private / link-local / cloud-metadata addresses even when a listed domain resolves to one** — an external app must never reach `localhost` or `169.254.169.254`. |
| Embedded webview (Phase 1) | `allowlist` | High | Reuses `webviewAllowlist` + the existing Rust `on_navigation` firewall verbatim. |
| Background / scheduled execution (Phase 3) | `prompt` + own design doc | High | Explicit consent; **separate design doc + sign-off** before building (roadmap XL). |
| Sidecar binaries (Phase 4) | `prompt` + own design doc | High | **Separate design doc + sign-off**; packaging/signing/sandbox-escape surface. |

`allowlist`-style capabilities stay Rust-bounded **even for trusted apps** (§1.3): trust removes prompts, never a firewall.

---

## 3. Generalized capability plumbing — a registry

Capability metadata is currently duplicated across `appManifest.ts` (the valid list, maintained twice — the union *and* the `validateManifest` literal), `ApprovalModal.tsx` (`CAPABILITY_LABELS`), `externalApps.ts` (`CAPABILITY_WORDS`), plus prose in the docs. Adding a capability means editing all of them and hoping they stay consistent.

**Phase 0 introduces `src/lib/capabilities.ts`** — one exhaustive registry keyed by capability id:

```ts
export interface CapabilityMeta {
  id: AppCapability;
  label: string;        // approval modal + install screen (e.g. "Web search + fetch")
  short: string;        // update-diff wording (e.g. "Web search")
  blurb: string;        // one-line "what it does" for the install screen + docs
  risk: 'low' | 'medium' | 'high';
  gating: 'declare' | 'prompt' | 'allowlist';
  allowlistField?: keyof AppManifest;  // e.g. 'webviewAllowlist' for allowlist-gated caps
}

// Record<AppCapability, …> forces an entry for every union member (TS-exhaustive).
export const CAPABILITIES: Record<AppCapability, CapabilityMeta> = { … };
export const ALL_CAPABILITIES = Object.keys(CAPABILITIES) as AppCapability[];
```

Then the scattered copies become derivations:
- `appManifest.ts` — `validateManifest` checks against `ALL_CAPABILITIES` (delete the hand-maintained literal); the `AppCapability` union stays the type source, and `Record<AppCapability, …>` makes the registry exhaustive at compile time.
- `ApprovalModal.tsx` / `externalApps.ts` — labels/words read from the registry.
- The install screen (§2) and the Docs app read from it too.

**Net effect (the roadmap's S-effort goal): a new capability = one union member + one registry entry + one bridge guard + (for `allowlist`/native) one Rust command.** No more chasing four files.

This refactor is behavior-preserving for the five existing capabilities and is verifiable by `tsc` + the browser preview (no native surface), so it can merge without a packaged-app round-trip — unlike the capabilities that follow it.

---

## 4. Native test harness

Native surfaces can't be verified by `tsc` or the Vite/browser preview — only the packaged WKWebView app proves them. Phase 0 makes that loop repeatable:

1. **`scripts/native-smoke.sh`** — one command for the build→install loop from AGENTS.md: export the signing env, `CARGO_TARGET_DIR="$PWD/src-tauri/target" npm run tauri build`, do the rename dance, copy `ChatOSS.app` to `/Applications`, launch. **Build + install only — it never tags, publishes, or mirrors a release** (that stays a deliberate, owner-approved step).
2. **A capability self-test `.aip` app** (`dev/` artifact, not shipped in the public dock) — the native analogue of the existing browser-preview self-test app. It exercises each native capability and renders PASS / FAIL / not-available. It starts minimal in Phase 0 and grows one check per capability, so every increment has a concrete thing the owner clicks through in the real app. First real checks land with notifications (the first quick-win).

---

## Decisions (owner, 2026-07-22)

- **D1 — Trust tiers → three tiers.** Add a user-granted **trusted-external** tier now (§1), engineered against the footgun: trust is granted only in the Apps-manager chrome, defaults off, reduces prompting but never widens declared power, and can **never** widen a Rust-enforced allowlist/SSRF boundary. Provenance/signing still deferred.
- **D2 — Install disclosure → yes.** One-time install consent screen for external apps listing every requested capability + allowlist, Install/Cancel (§2).
- **D3 — Gating posture → stricter.** Notifications, clipboard-write, and system-tray move from declare-only to `prompt`; open-external requires a manifest allowlist (http/https/mailto only) **and** prompts; host-HTTP keeps its allowlist + Rust SSRF guard (§2 table).

### Implementation order (each merged before the next; native ones stop for owner test)

1. **Capability registry refactor** — `src/lib/capabilities.ts` as the single source of truth (id, label, short, blurb, risk, `gating`, `allowlistField`); rewire `appManifest`/`ApprovalModal`/`externalApps`/docs to derive from it. tsc + browser-preview verifiable → merges without a packaged-app round-trip.
2. **Trusted-tier + install-disclosure UX** — the trust toggle in the Apps manager + the trust-aware short-circuit in `approvals.ts`, and the install consent screen. Browser-preview verifiable (no native surface) but security-sensitive → build + hand to owner.
3. **`scripts/native-smoke.sh`** + the seed of the capability self-test `.aip`.
4. **Notifications** (first native capability) — the end-to-end shakeout of the whole pattern; first packaged build handed to the owner to test in the real app.

Then per the roadmap: embedded webview (Phase 1, rebuild PageCOW) → rest of Phase 2 → Phase 3 background execution (own design doc) → Phase 4.
